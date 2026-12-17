import { isInkling2MiniModelId } from "@linger/service-kit/featured-models";

import { cn } from "@/lib/cn";

import type { LocalModel } from "./local-models-queries";
import claudeLogo from "./logos/claude.svg";
import deepseekLogo from "./logos/deepseek.svg";
import gemmaLogo from "./logos/gemma.svg";
import glmLogo from "./logos/glm.svg";
import grokLogo from "./logos/grok.svg";
import inclusionAiLogo from "./logos/inclusionai.png";
import kimiLogo from "./logos/kimi.svg";
import kokoroLogo from "./logos/kokoro.webp";
import liquidAiLogo from "./logos/liquidai.webp";
import loyalAiLogo from "./logos/loyalai.webp";
import metaLogo from "./logos/meta.svg";
import mistralLogo from "./logos/mistral.svg";
import mossLogo from "./logos/moss.webp";
import nanbeigeLogo from "./logos/nanbeige.webp";
import nvidiaLogo from "./logos/nvidia.webp";
import openbmbLogo from "./logos/openbmb.webp";
import openaiLogo from "./logos/openai.svg";
import ornithLogo from "./logos/ornith.png";
import phiLogo from "./logos/phi.svg";
import prismMlLogo from "./logos/prismml.webp";
import qwenLogo from "./logos/qwen.svg";
import senseVoiceLogo from "./logos/sensevoice.svg";
import thinkingMachinesLogo from "./logos/thinkingmachines.png";
import ukisaiLogo from "./logos/ukisai.webp";
import xhtokenLogo from "./logos/xhtoken.png";

interface ModelBrandAsset {
  /** Whether the logo is a full-bleed square badge/avatar vs a transparent mark. */
  readonly fullBleed?: boolean;
  readonly id: string;
  /** A one-color dark mark, drawn light on the dark theme's tiles. */
  readonly invertInDark?: boolean;
  readonly src: string;
}

const familyBrands: Partial<
  Record<NonNullable<LocalModel["family"]>, ModelBrandAsset>
> = {
  claude: { id: "claude", src: claudeLogo },
  deepseek: { id: "deepseek", src: deepseekLogo },
  gemma: { id: "gemma", src: gemmaLogo },
  glm: { id: "glm", src: glmLogo },
  grok: { id: "grok", src: grokLogo },
  kimi: { fullBleed: true, id: "kimi", src: kimiLogo },
  llama: { id: "meta", src: metaLogo },
  mistral: { id: "mistral", src: mistralLogo },
  openai: { id: "openai", src: openaiLogo },
  phi: { id: "phi", src: phiLogo },
  qwen: { id: "qwen", src: qwenLogo },
};

const thinkingMachinesBrand: ModelBrandAsset = {
  fullBleed: true,
  id: "thinkingmachines",
  src: thinkingMachinesLogo,
};

const loyalAiBrand: ModelBrandAsset = {
  fullBleed: true,
  id: "loyalai",
  src: loyalAiLogo,
};

const sourceOrgBrands: Readonly<Record<string, ModelBrandAsset>> = {
  // ConwayResearch's repositories moved to LoyalAI on Hugging Face.
  conwayresearch: loyalAiBrand,
  inclusionai: { fullBleed: true, id: "inclusionai", src: inclusionAiLogo },
  liquidai: { id: "liquidai", invertInDark: true, src: liquidAiLogo },
  loyalai: loyalAiBrand,
  nanbeige: { fullBleed: true, id: "nanbeige", src: nanbeigeLogo },
  nvidia: { id: "nvidia", src: nvidiaLogo },
  openbmb: { id: "openbmb", src: openbmbLogo },
  "ornith-ai": { fullBleed: true, id: "ornith", src: ornithLogo },
  "prism-ml": { id: "prismml", invertInDark: true, src: prismMlLogo },
  thinkingmachines: thinkingMachinesBrand,
  ukisai: { fullBleed: true, id: "ukisai", src: ukisaiLogo },
  xhtoken: { id: "xhtoken", src: xhtokenLogo },
};

// A catalog id names its publisher even when the weights come from a
// re-quantizer such as unsloth or bartowski, and a fine-tune keeps its own
// publisher's mark rather than its base model's family.
const modelIdPrefixBrands: readonly (readonly [string, ModelBrandAsset])[] = [
  ["ornith-", sourceOrgBrands["ornith-ai"]!],
  ["spark-", sourceOrgBrands.xhtoken!],
  ["ling-", sourceOrgBrands.inclusionai!],
  ["minicpm", sourceOrgBrands.openbmb!],
  ["nanbeige", sourceOrgBrands.nanbeige!],
  ["nemotron-", sourceOrgBrands.nvidia!],
  ["lfm", sourceOrgBrands.liquidai!],
  ["ternary-bonsai-", sourceOrgBrands["prism-ml"]!],
  ["underdog-", loyalAiBrand],
  ["swift-qwen", sourceOrgBrands.ukisai!],
  ["qwen", familyBrands.qwen!],
];

const senseVoiceBrand: ModelBrandAsset = {
  id: "sensevoice",
  src: senseVoiceLogo,
};

const speechModelIdPrefixBrands: readonly (readonly [
  string,
  ModelBrandAsset,
])[] = [
  ["whisper", familyBrands.openai!],
  ["sensevoice", senseVoiceBrand],
  ["qwen", familyBrands.qwen!],
  ["funasr", senseVoiceBrand],
  ["fun-asr", senseVoiceBrand],
  ["kokoro", { fullBleed: true, id: "kokoro", src: kokoroLogo }],
  ["moss", { fullBleed: true, id: "moss", src: mossLogo }],
];

function resolveSpeechModelBrand(modelId: string): ModelBrandAsset | undefined {
  const lowerId = modelId.toLowerCase();
  for (const [prefix, brand] of speechModelIdPrefixBrands) {
    if (lowerId.startsWith(prefix)) return brand;
  }
  return undefined;
}

function huggingFaceOrgSlug(sourceUrl: string | undefined): string | undefined {
  if (!sourceUrl) return undefined;
  try {
    const parsed = new URL(sourceUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      host !== "huggingface.co" &&
      host !== "www.huggingface.co" &&
      host !== "hf.co"
    ) {
      return undefined;
    }
    const [org] = parsed.pathname.split("/").filter(Boolean);
    return org?.toLowerCase();
  } catch {
    return undefined;
  }
}

function resolveModelBrand(model: LocalModel): ModelBrandAsset | undefined {
  if (isInkling2MiniModelId(model.id)) return thinkingMachinesBrand;
  const lowerId = model.id.toLowerCase();
  for (const [prefix, brand] of modelIdPrefixBrands) {
    if (lowerId.startsWith(prefix)) return brand;
  }
  if (model.family && model.family !== "other") {
    return familyBrands[model.family];
  }
  const org = huggingFaceOrgSlug(model.source_url);
  if (org && Object.hasOwn(sourceOrgBrands, org)) {
    return sourceOrgBrands[org];
  }
  return undefined;
}

function DefaultModelMark() {
  return (
    <svg
      aria-hidden
      className="size-4 shrink-0"
      fill="none"
      viewBox="0 0 20 20"
    >
      <path
        d="M10 3.25 16.5 7 10 10.75 3.5 7 10 3.25Z"
        fill="currentColor"
        fillOpacity={0.09}
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth={1.45}
      />
      <path
        d="M3.5 10.5 10 14.25l6.5-3.75M3.5 13.75 10 17.5l6.5-3.75"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={0.75}
        strokeWidth={1.35}
      />
    </svg>
  );
}

function BrandIconTile({
  brand,
  dataFamily,
  muted,
}: {
  brand: ModelBrandAsset | undefined;
  dataFamily?: string;
  muted: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg ring-1 ring-inset ring-border/45",
        brand?.fullBleed ? "bg-card" : "bg-muted/35 text-foreground/65",
      )}
      data-brand={brand?.id ?? "default"}
      data-family={dataFamily}
    >
      {brand ? (
        <img
          alt=""
          aria-hidden
          className={cn(
            "shrink-0 transition-[filter,opacity] duration-150",
            brand.fullBleed
              ? "size-full object-cover"
              : "size-[19px] object-contain",
            brand.invertInDark && "[:root[data-theme=dark]_&]:invert",
            muted && "opacity-75 grayscale",
          )}
          src={brand.src}
        />
      ) : (
        <DefaultModelMark />
      )}
    </span>
  );
}

/** Official brand or publisher icon for a local model row. */
export function ModelBrandIcon({
  model,
  muted = false,
}: {
  model: LocalModel;
  muted?: boolean;
}) {
  return (
    <BrandIconTile
      brand={resolveModelBrand(model)}
      dataFamily={model.family ?? "other"}
      muted={muted}
    />
  );
}

/** Official brand or publisher icon for a local speech model row. */
export function SpeechModelBrandIcon({
  modelId,
  muted = false,
}: {
  modelId: string;
  muted?: boolean;
}) {
  return (
    <BrandIconTile brand={resolveSpeechModelBrand(modelId)} muted={muted} />
  );
}

/** Real Thinking Machines mark for the Inkling 2 Mini spotlight fallback. */
export function ThinkingMachinesMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-card ring-1 ring-inset ring-border/45",
        className,
      )}
      data-brand="thinkingmachines"
    >
      <img
        alt=""
        aria-hidden
        className="size-full shrink-0 object-cover"
        src={thinkingMachinesLogo}
      />
    </span>
  );
}
