export interface BuildFlavorSelection {
  readonly id: string;
  readonly overrides: Record<string, unknown> | null;
}

export declare function normalizeHttpsFeedUrl(
  raw: string,
  label?: string,
): string;

export declare function readFlavorsTable(
  desktopDir: string,
): Record<string, Record<string, unknown>>;

export declare function resolveBuildFlavor(
  desktopDir: string,
  rawFlavor?: string,
  env?: Record<string, string | undefined>,
): BuildFlavorSelection;

export declare function localInstallationFlavorDefines(
  flavor: BuildFlavorSelection,
): Record<string, string>;

export declare function readStableUpdatePublicKey(desktopDir: string): string;

export declare function resolveBuildUpdatePublicKey(
  desktopDir: string,
  flavor: BuildFlavorSelection,
  env?: Record<string, string | undefined>,
): string | null;

export declare function desktopFlavorDefines(
  flavor: BuildFlavorSelection,
): Record<string, string>;
