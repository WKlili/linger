// postgres.exe refuses a token in which Administrators is enabled. pg_ctl and
// initdb start it from a restricted copy of their own token with that group
// (and Power Users) disabled; this fixed program does the same for a service
// the supervisor runs, so the service stays its child and keeps its pipes.
// The command line arrives on stdin, never in argv.
export const WITHOUT_ADMINISTRATORS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# Progress records would reach the service log as CLIXML.
$ProgressPreference = 'SilentlyContinue'
try {
  # A caller's PowerShell 7 modules can prevent Add-Type from loading.
  $env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $command = [string]([Console]::In.ReadToEnd() | ConvertFrom-Json)
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

public static class LingerWithoutAdministrators {
  [StructLayout(LayoutKind.Sequential)]
  struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;
    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInformation { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct JobObjectBasicLimitInformation {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct JobObjectExtendedLimitInformation {
    public JobObjectBasicLimitInformation BasicLimitInformation;
    public IoCounters IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  const uint CREATE_SUSPENDED = 0x00000004u;
  const uint CREATE_NO_WINDOW = 0x08000000u;
  const int STARTF_USESHOWWINDOW = 0x00000001;
  const int STARTF_USESTDHANDLES = 0x00000100;
  const short SW_HIDE = 0;
  const int JobObjectExtendedLimitInfoClass = 9;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000u;

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disableCount, SidAndAttributes[] disable,
    uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr restricted);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SetTokenInformation(IntPtr token, int infoClass, ref IntPtr info, int length);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessAsUserW(IntPtr token, string application, StringBuilder commandLine,
    IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment,
    string directory, ref StartupInfo startup, out ProcessInformation process);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObjectW(IntPtr jobAttributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobObjectExtendedLimitInformation info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  static byte[] Binary(SecurityIdentifier sid) {
    byte[] bytes = new byte[sid.BinaryLength];
    sid.GetBinaryForm(bytes, 0);
    return bytes;
  }

  public static int Run(string commandLine) {
    IntPtr token, restricted;
    if (!OpenProcessToken(GetCurrentProcess(), 0xF01FF, out token)) throw new Win32Exception();
    SecurityIdentifier[] disabled = {
      new SecurityIdentifier("S-1-5-32-544"), new SecurityIdentifier("S-1-5-32-547") };
    GCHandle[] pins = new GCHandle[disabled.Length];
    SidAndAttributes[] disable = new SidAndAttributes[disabled.Length];
    try {
      for (int i = 0; i < disabled.Length; i++) {
        pins[i] = GCHandle.Alloc(Binary(disabled[i]), GCHandleType.Pinned);
        disable[i].Sid = pins[i].AddrOfPinnedObject();
      }
      if (!CreateRestrictedToken(token, 0, (uint)disable.Length, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted))
        throw new Win32Exception();
    } finally {
      foreach (GCHandle pin in pins) if (pin.IsAllocated) pin.Free();
      CloseHandle(token);
    }
    // An elevated token's default DACL grants Administrators, now deny-only,
    // and SYSTEM. PostgreSQL's processes must open each other's objects, so
    // the user is granted too, as pg_ctl does.
    RawAcl acl = new RawAcl(GenericAcl.AclRevision, 3);
    SecurityIdentifier[] granted = {
      WindowsIdentity.GetCurrent().User, new SecurityIdentifier("S-1-5-18"), new SecurityIdentifier("S-1-5-32-544") };
    for (int i = 0; i < granted.Length; i++)
      acl.InsertAce(i, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x10000000, granted[i], false, null));
    byte[] dacl = new byte[acl.BinaryLength];
    acl.GetBinaryForm(dacl, 0);
    GCHandle daclPin = GCHandle.Alloc(dacl, GCHandleType.Pinned);
    try {
      IntPtr defaultDacl = daclPin.AddrOfPinnedObject();
      if (!SetTokenInformation(restricted, 6, ref defaultDacl, IntPtr.Size)) throw new Win32Exception();
    } finally { daclPin.Free(); }
    StartupInfo startup = new StartupInfo();
    startup.cb = Marshal.SizeOf(typeof(StartupInfo));
    startup.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
    startup.wShowWindow = SW_HIDE;
    startup.hStdInput = GetStdHandle(-10);
    startup.hStdOutput = GetStdHandle(-11);
    startup.hStdError = GetStdHandle(-12);
    // Bind the child and every descendant it spawns to a non-inheritable Job
    // Object (lpJobAttributes = NULL so children never keep the job handle
    // open despite inheritHandles = true). Closing this handle when the wrapper
    // is terminated or exits atomically terminates postgres and all forked
    // backend processes without PPID-snapshot races.
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) {
      int jobError = Marshal.GetLastWin32Error();
      CloseHandle(restricted);
      throw new Win32Exception(jobError);
    }
    ProcessInformation child = new ProcessInformation();
    bool assigned = false;
    try {
      JobObjectExtendedLimitInformation limits = new JobObjectExtendedLimitInformation();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInfoClass, ref limits, (uint)Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation)))) {
        int limitError = Marshal.GetLastWin32Error();
        CloseHandle(restricted);
        throw new Win32Exception(limitError);
      }
      bool started = CreateProcessAsUserW(restricted, null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero,
        true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, null, ref startup, out child);
      int error = Marshal.GetLastWin32Error();
      CloseHandle(restricted);
      if (!started) throw new Win32Exception(error);
      if (!AssignProcessToJobObject(job, child.hProcess)) {
        int assignError = Marshal.GetLastWin32Error();
        TerminateProcess(child.hProcess, 1);
        throw new Win32Exception(assignError);
      }
      assigned = true;
      if (ResumeThread(child.hThread) == 0xFFFFFFFFu) {
        int resumeError = Marshal.GetLastWin32Error();
        throw new Win32Exception(resumeError);
      }
      CloseHandle(child.hThread);
      child.hThread = IntPtr.Zero;
      WaitForSingleObject(child.hProcess, 0xFFFFFFFFu);
      int code;
      GetExitCodeProcess(child.hProcess, out code);
      return code;
    } finally {
      if (assigned) TerminateJobObject(job, 1);
      if (child.hThread != IntPtr.Zero) CloseHandle(child.hThread);
      if (child.hProcess != IntPtr.Zero) CloseHandle(child.hProcess);
      CloseHandle(job);
    }
  }
}
'@
  exit ([LingerWithoutAdministrators]::Run($command))
} catch {
  # Plain output: it reaches the service log even where PowerShell runs in
  # Constrained Language mode and refuses Add-Type.
  'Could not start the service with Administrators disabled: ' + $_.Exception.Message
  exit 1
}
`;

/**
 * The command line that the Microsoft C runtime, which PostgreSQL's tools use,
 * splits back into exactly `executable` and `args`.
 */
export function windowsCommandLine(executable: string, args: string[]) {
  return [executable, ...args]
    .map((value) =>
      value && !/[\s"]/.test(value)
        ? value
        : `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`,
    )
    .join(" ");
}
