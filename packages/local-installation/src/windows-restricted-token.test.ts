import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  WITHOUT_ADMINISTRATORS_SCRIPT,
  windowsCommandLine,
} from "./windows-restricted-token.js";

it("quotes only the arguments the C runtime would split or lose", () => {
  expect(
    windowsCommandLine("C:\\pg\\bin\\postgres.exe", ["-p", "15432", "-k", ""]),
  ).toBe('C:\\pg\\bin\\postgres.exe -p 15432 -k ""');
  expect(
    windowsCommandLine("C:\\Program Files\\pg\\postgres.exe", [
      "-D",
      "C:\\Users\\Nora\\Nouveau dossier é\\data\\",
      'say "hi"',
      'a\\"b',
      "trailing\\",
    ]),
  ).toBe(
    '"C:\\Program Files\\pg\\postgres.exe" -D "C:\\Users\\Nora\\Nouveau dossier é\\data\\\\" "say \\"hi\\"" "a\\\\\\"b" trailing\\',
  );
});

it("contains restricted child trees inside a non-inheritable kill-on-close Job Object", () => {
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "CreateJobObjectW(IntPtr.Zero, null)",
  );
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000u",
  );
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "JobObjectExtendedLimitInfoClass = 9",
  );
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).not.toContain("BREAKAWAY");
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).not.toContain("CREATE_NEW_CONSOLE");
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).not.toContain("DETACHED_PROCESS");

  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "CREATE_NO_WINDOW = 0x08000000u",
  );
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "STARTF_USESHOWWINDOW = 0x00000001",
  );
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "STARTF_USESTDHANDLES = 0x00000100",
  );
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain("SW_HIDE = 0");
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "startup.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;",
  );
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "startup.wShowWindow = SW_HIDE;",
  );

  // Extract the exact dwCreationFlags (7th) argument passed to CreateProcessAsUserW
  // so conflicting console creation flags cannot slip into the expression.
  const callMatch =
    /(?<!extern\s+bool\s+)CreateProcessAsUserW\s*\(([^;]+?)\)\s*;/.exec(
      WITHOUT_ADMINISTRATORS_SCRIPT,
    );
  expect(callMatch).not.toBeNull();
  const callArgs = callMatch![1]!.split(",").map((part) => part.trim());
  expect(callArgs[6]).toBe("CREATE_SUSPENDED | CREATE_NO_WINDOW");

  // Create suspended without a console window, assign to the job before resuming, and terminate the job on exit.
  const createIdx = callMatch!.index;
  const assignIdx = WITHOUT_ADMINISTRATORS_SCRIPT.indexOf(
    "AssignProcessToJobObject(job, child.hProcess)",
  );
  const resumeIdx = WITHOUT_ADMINISTRATORS_SCRIPT.indexOf(
    "ResumeThread(child.hThread)",
  );
  const terminateJobIdx = WITHOUT_ADMINISTRATORS_SCRIPT.indexOf(
    "TerminateJobObject(job, 1)",
  );
  expect(createIdx).toBeGreaterThan(-1);
  expect(assignIdx).toBeGreaterThan(createIdx);
  expect(resumeIdx).toBeGreaterThan(assignIdx);
  expect(terminateJobIdx).toBeGreaterThan(resumeIdx);
  expect(WITHOUT_ADMINISTRATORS_SCRIPT).toContain(
    "TerminateProcess(child.hProcess, 1)",
  );
});

it.skipIf(process.platform !== "win32")(
  "terminates child and sleeping grandchild when the PowerShell wrapper is killed",
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "linger-job-object-"));
    const scriptPath = path.join(dir, "without-admins.ps1");
    const pidFile = path.join(dir, "grandchild.pid");
    let grandchildPid: number | undefined;
    let wrapper: ReturnType<typeof spawn> | undefined;
    try {
      await writeFile(scriptPath, WITHOUT_ADMINISTRATORS_SCRIPT, "utf8");
      const childScript = `
        const { spawn } = require("node:child_process");
        const fs = require("node:fs");
        const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
          detached: true,
          stdio: "ignore",
        });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid), "utf8");
        grandchild.unref();
        setTimeout(() => {}, 30000);
      `;
      const powershell = path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      let output = "";
      wrapper = spawn(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      wrapper.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      wrapper.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      wrapper.stdin!.end(
        JSON.stringify(
          windowsCommandLine(process.execPath, ["-e", childScript]),
        ),
        "utf8",
      );

      const startDeadline = Date.now() + 20_000;
      while (Date.now() < startDeadline) {
        if (wrapper.exitCode !== null) {
          throw new Error(
            `Wrapper exited early (${wrapper.exitCode}): ${output.trim()}`,
          );
        }
        const raw = await readFile(pidFile, "utf8").catch(() => "");
        const parsed = Number.parseInt(raw.trim(), 10);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(grandchildPid, output).toBeDefined();
      expect(() => process.kill(grandchildPid!, 0)).not.toThrow();

      wrapper.kill("SIGKILL");
      const exitDeadline = Date.now() + 10_000;
      let gone = false;
      while (Date.now() < exitDeadline) {
        try {
          process.kill(grandchildPid!, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            gone = true;
            break;
          }
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(
        gone,
        `grandchild PID ${grandchildPid} survived wrapper kill`,
      ).toBe(true);
    } finally {
      try {
        wrapper?.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      if (grandchildPid) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
  35_000,
);
