import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  LANGUAGE_STORAGE_KEY,
  LANGUAGES,
  restoreLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountSettingsPage } from "./account-settings-page";
import { SettingsLayout } from "./settings-page";

const chinese = zhCN.settings;
const chineseName = LANGUAGES.find(({ tag }) => tag === "zh-CN")!.name;

describe("Language settings in General preferences", () => {
  it("offers each language under its own name, with English chosen", async () => {
    renderGeneralSettings();
    const select = await screen.findByRole("combobox", {
      name: "Interface language",
    });
    expect(select).toHaveValue("en");
    expect(select).toHaveTextContent("English");
    fireEvent.click(select);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(
      LANGUAGES.map(({ name }) => name),
    );
    expect(options[1]!.querySelector("[lang]")).toHaveAttribute(
      "lang",
      "zh-CN",
    );
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBeNull();
  });

  it("switches the page and the Settings navigation without a reload", async () => {
    renderGeneralSettings();
    await chooseLanguage("Interface language", chineseName);

    expect(
      await screen.findByRole("heading", { level: 1, name: chinese.general }),
    ).toBeVisible();
    const sections = screen.getByRole("navigation", { name: chinese.sections });
    expect(
      within(sections).getByRole("link", { name: chinese.general }),
    ).toBeVisible();
    expect(
      within(sections).getByRole("link", { name: chinese.models }),
    ).toBeVisible();
    const chineseSelect = screen.getByRole("combobox", {
      name: chinese.interfaceLanguage,
    });
    expect(chineseSelect).toBeVisible();
    expect(chineseSelect).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText("Interface language")).not.toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute("lang", "zh-CN");
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("zh-CN");

    await chooseLanguage(chinese.interfaceLanguage, "English");
    expect(
      await screen.findByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    expect(document.documentElement).toHaveAttribute("lang", "en");
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("en");
  });

  it("opens in the language chosen on an earlier visit", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    await restoreLanguage();
    renderGeneralSettings();
    expect(
      await screen.findByRole("combobox", { name: chinese.interfaceLanguage }),
    ).toHaveValue("zh-CN");
    expect(
      screen.getByRole("heading", { level: 1, name: chinese.general }),
    ).toBeVisible();
  });
});

describe("Theme settings in General preferences", () => {
  it("applies Black immediately and switches back to Light", async () => {
    renderGeneralSettings();
    const group = within(
      await screen.findByRole("radiogroup", { name: "Theme" }),
    );
    const light = group.getByRole("radio", { name: "Light" });
    const black = group.getByRole("radio", { name: "Black" });
    expect(light).toBeChecked();
    expect(localStorage.getItem("linger.theme")).toBeNull();

    fireEvent.click(black);
    expect(black).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("linger.theme")).toBe("dark");

    fireEvent.click(light);
    expect(light).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("linger.theme")).toBe("light");
  });

  it("keeps the switch usable when storage is blocked", async () => {
    renderGeneralSettings();
    const black = await screen.findByRole("radio", { name: "Black" });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage unavailable");
    });
    fireEvent.click(black);
    expect(black).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});

async function chooseLanguage(label: string, name: string) {
  fireEvent.click(await screen.findByRole("combobox", { name: label }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

function renderGeneralSettings() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
        <RouterProvider
          router={createMemoryRouter(
            [
              {
                children: [
                  { element: <AccountSettingsPage />, path: "general" },
                ],
                element: <SettingsLayout />,
                path: "/t/:tenantId/settings",
              },
            ],
            { initialEntries: ["/t/tenant-northstar/settings/general"] },
          )}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}
