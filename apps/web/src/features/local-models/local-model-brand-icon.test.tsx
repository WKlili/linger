import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ModelBrandIcon } from "./local-model-brand-icon";
import { localModel } from "./local-models-test-support";

function renderBrandTile(
  fields: Parameters<typeof localModel>[0],
): HTMLElement {
  const { container } = render(<ModelBrandIcon model={localModel(fields)} />);
  const tile = container.querySelector<HTMLElement>("[data-brand]");
  expect(tile).not.toBeNull();
  return tile!;
}

describe("ModelBrandIcon", () => {
  it("resolves all third-party publisher brands from official Hugging Face source URLs", () => {
    const cases: readonly {
      expectedBrand: string;
      id: string;
      name: string;
      sourceUrl: string;
    }[] = [
      {
        expectedBrand: "openbmb",
        id: "custom-model:Q4_K_M",
        name: "MiniCPM5 15B-A2.5B",
        sourceUrl: "https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B-GGUF",
      },
      {
        expectedBrand: "nanbeige",
        id: "custom-model:Q4_K_M",
        name: "Nanbeige4.3 3B",
        sourceUrl: "https://huggingface.co/Nanbeige/Nanbeige4.3-3B-GGUF",
      },
      {
        expectedBrand: "ukisai",
        id: "custom-model:IQ3_S",
        name: "Swift-Qwen4 35B-A3B",
        sourceUrl:
          "https://huggingface.co/ukisai/Swift-Qwen4-35B-A3B-GSQ-RCO-GGUF",
      },
      {
        expectedBrand: "conwayresearch",
        id: "custom-model:IQ2_M",
        name: "Underdog-Saluki 27B",
        sourceUrl:
          "https://huggingface.co/ConwayResearch/Underdog-Saluki-27B-1.0",
      },
      {
        expectedBrand: "nvidia",
        id: "custom-model:IQ4_XS",
        name: "Nemotron 3 Nano 30B-A3B",
        sourceUrl: "https://huggingface.co/nvidia/Nemotron-3-Nano-30B-A3B-GGUF",
      },
      {
        expectedBrand: "liquidai",
        id: "custom-model:Q4_0",
        name: "LFM2.5 24B-A2B",
        sourceUrl: "https://huggingface.co/LiquidAI/LFM2.5-24B-A2B-GGUF",
      },
      {
        expectedBrand: "recursivesi",
        id: "custom-model:UD-Q3_K_XL",
        name: "Flint 40B-A2.5B",
        sourceUrl: "https://huggingface.co/RecursiveSI/Flint",
      },
    ];

    for (const testCase of cases) {
      const tile = renderBrandTile({
        family: "other",
        id: testCase.id,
        name: testCase.name,
        source_url: testCase.sourceUrl,
      });
      expect(tile).toHaveAttribute("data-brand", testCase.expectedBrand);
      expect(tile).toHaveAttribute("data-family", "other");
      expect(tile.querySelector("img")).not.toBeNull();
    }
  });

  it("falls back to model-ID prefixes when models use community GGUF repositories", () => {
    const cases: readonly {
      expectedBrand: string;
      id: string;
      name: string;
      sourceUrl?: string;
    }[] = [
      {
        expectedBrand: "openbmb",
        id: "minicpm5-15b-a2.5b:IQ4_XS",
        name: "MiniCPM5 15B-A2.5B",
        sourceUrl: "https://huggingface.co/bartowski/MiniCPM5-15B-A2.5B-GGUF",
      },
      {
        expectedBrand: "nanbeige",
        id: "nanbeige4.3-3b-q6k:Q6_K",
        name: "Nanbeige4.3 3B",
        sourceUrl: "https://huggingface.co/unsloth/Nanbeige4.3-3B-GGUF",
      },
      {
        expectedBrand: "ukisai",
        id: "swift-qwen4-35b-a3b-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
        name: "Swift-Qwen4 35B-A3B",
        sourceUrl: "https://huggingface.co/unsloth/Swift-Qwen4-35B-A3B-GGUF",
      },
      {
        expectedBrand: "conwayresearch",
        id: "underdog-saluki-27b:IQ2-mix",
        name: "Underdog-Saluki 27B",
        sourceUrl: "https://huggingface.co/LoyalAI/Underdog-Saluki-27B-1.0",
      },
      {
        expectedBrand: "nvidia",
        id: "nemotron-3-nano-30b-a3b:IQ4_XS",
        name: "Nemotron 3 Nano 30B-A3B",
        sourceUrl:
          "https://huggingface.co/unsloth/Nemotron-3-Nano-30B-A3B-GGUF",
      },
      {
        expectedBrand: "liquidai",
        id: "lfm2.5-24b-a2b-q4kxl-poly:UD-Q4_K_XL",
        name: "LFM2.5 24B-A2B",
        sourceUrl: "https://huggingface.co/unsloth/LFM2.5-24B-A2B-GGUF",
      },
      {
        expectedBrand: "recursivesi",
        id: "flint-40b-a2.5b-q3kxl-poly:UD-Q3_K_XL",
        name: "Flint 40B-A2.5B",
        sourceUrl: "https://huggingface.co/unsloth/flint-GGUF",
      },
      {
        expectedBrand: "ornith",
        id: "ornith-1.5-35b-a3b-apexicompact-poly:ApexICompact",
        name: "Ornith 1.5 35B-A3B",
        sourceUrl: "https://huggingface.co/mudler/Ornith-1.5-35B-A3B-GGUF",
      },
    ];

    for (const testCase of cases) {
      const tile = renderBrandTile({
        family: "other",
        id: testCase.id,
        name: testCase.name,
        source_url: testCase.sourceUrl,
      });
      expect(tile).toHaveAttribute("data-brand", testCase.expectedBrand);
      expect(tile.querySelector("img")).not.toBeNull();
    }
  });

  it("matches third-party publisher orgs and prefixes ahead of architecture family", () => {
    expect(
      renderBrandTile({
        family: "qwen",
        id: "swift-qwen4-35b-a3b-gsq-iq3s:GSQ-RCO-IQ3_S",
        name: "Swift-Qwen4 35B-A3B",
        source_url:
          "https://huggingface.co/ukisai/Swift-Qwen4-35B-A3B-GSQ-RCO-GGUF",
      }),
    ).toHaveAttribute("data-brand", "ukisai");

    expect(
      renderBrandTile({
        family: "qwen",
        id: "underdog-saluki-27b:IQ2-mix",
        name: "Underdog-Saluki 27B",
      }),
    ).toHaveAttribute("data-brand", "conwayresearch");

    expect(
      renderBrandTile({
        family: "llama",
        id: "llama-3.1-nemotron-nano-8b:Q4_K_M",
        name: "Nemotron Nano 8B",
        source_url: "https://huggingface.co/nvidia/Llama-3.1-Nemotron-Nano-8B",
      }),
    ).toHaveAttribute("data-brand", "nvidia");
  });

  it("preserves family marks for Gemma and Qwen models and existing publishers", () => {
    expect(
      renderBrandTile({
        family: "gemma",
        id: "gemma-4-26b-a4b:UD-Q4_K_M",
        name: "Gemma 4 26B-A4B",
        source_url: "https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF",
      }),
    ).toHaveAttribute("data-brand", "gemma");

    expect(
      renderBrandTile({
        family: "gemma",
        id: "gemma-4-12b-it:IQ4_XS",
        name: "Gemma 4 12B",
        source_url: "https://huggingface.co/unsloth/gemma-4-12b-it-GGUF",
      }),
    ).toHaveAttribute("data-brand", "gemma");

    expect(
      renderBrandTile({
        family: "qwen",
        id: "qwen3.8-27b-q8:Q8_0",
        name: "Qwen3.8 27B",
        source_url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF",
      }),
    ).toHaveAttribute("data-brand", "qwen");

    expect(
      renderBrandTile({
        family: "qwen",
        id: "inkling-2-mini:UD-Q4_K_M",
        name: "Inkling 2 Mini",
        source_url: "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF",
      }),
    ).toHaveAttribute("data-brand", "thinkingmachines");

    const fallback = renderBrandTile({
      family: "other",
      id: "unknown-community-model:Q4_K_M",
      name: "Unknown Model",
      source_url: "https://huggingface.co/someone/Unknown-Model-GGUF",
    });
    expect(fallback).toHaveAttribute("data-brand", "default");
    expect(fallback.querySelector("img")).toBeNull();
    expect(fallback.querySelector("svg")).not.toBeNull();
  });
});
