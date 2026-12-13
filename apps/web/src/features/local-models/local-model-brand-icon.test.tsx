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
  it("renders the PrismML brand tile for Ternary Bonsai with updated catalog metadata", () => {
    const tile = renderBrandTile({
      family: "other",
      id: "ternary-bonsai-2.5-27b:PTQ1_0",
      name: "Ternary Bonsai 2.5 27B (PTQ1_0)",
      quant: "PTQ1_0",
      source_url: "https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF",
    });

    expect(tile).toHaveAttribute("data-brand", "prismml");
    expect(tile).toHaveAttribute("data-family", "other");
    expect(tile.querySelector("img")).not.toBeNull();
  });

  it("renders the PrismML brand tile even for legacy kits reporting family qwen", () => {
    const withSourceUrl = renderBrandTile({
      family: "qwen",
      id: "ternary-bonsai-2.5-27b:PTQ1_0",
      name: "Ternary Bonsai 2.5 27B (PTQ1_0)",
      quant: "PTQ1_0",
      source_url: "https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF",
    });
    const withoutSourceUrl = renderBrandTile({
      family: "qwen",
      id: "ternary-bonsai-2.5-27b:PTQ1_0",
      name: "Ternary Bonsai 2.5 27B (PTQ1_0)",
      quant: "PTQ1_0",
    });
    const orgOnly = renderBrandTile({
      family: "qwen",
      id: "bonsai-2-8b:PTQ1_0",
      name: "Bonsai 2 8B (PTQ1_0)",
      quant: "PTQ1_0",
      source_url: "https://huggingface.co/prism-ml/Bonsai-2-8B-GGUF",
    });
    const hubIdOnly = renderBrandTile({
      family: "qwen",
      id: "prism-ml/Bonsai-2-8B-GGUF:PTQ1_0",
      name: "Bonsai 2 8B (PTQ1_0)",
      quant: "PTQ1_0",
    });

    expect(withSourceUrl).toHaveAttribute("data-brand", "prismml");
    expect(withoutSourceUrl).toHaveAttribute("data-brand", "prismml");
    expect(orgOnly).toHaveAttribute("data-brand", "prismml");
    expect(hubIdOnly).toHaveAttribute("data-brand", "prismml");
  });

  it("keeps Qwen models mapped to the Qwen brand tile", () => {
    const qwenModels = [
      {
        family: "qwen" as const,
        id: "qwen4-35b-a3b:UD-Q4_K_XL",
        name: "Qwen4 35B-A3B (UD-Q4_K_XL)",
        source_url: "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF",
      },
      {
        family: "qwen" as const,
        id: "qwen3.8-27b:UD-Q4_K_M",
        name: "Qwen3.8 27B (UD-Q4_K_M)",
        source_url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF",
      },
      {
        family: "qwen" as const,
        id: "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
        name: "Qwen3.8 Flash Next 125B-A6B (GSQ-RCO-IQ2_XS)",
        source_url: "https://huggingface.co/ISTA-DASLab/Qwen3.8-Flash-Next-GSQ",
      },
    ];

    for (const model of qwenModels) {
      expect(renderBrandTile(model)).toHaveAttribute("data-brand", "qwen");
    }
  });

  it("preserves existing publisher and family brand icons", () => {
    expect(
      renderBrandTile({
        family: "other",
        id: "ornith-1.5-9b:Q4_K_M",
        name: "Ornith 1.5 9B (Q4_K_M)",
        source_url: "https://huggingface.co/ornith-ai/Ornith-1.5-9B-GGUF",
      }),
    ).toHaveAttribute("data-brand", "ornith");
    expect(
      renderBrandTile({
        family: "other",
        id: "spark-x2.6-4b-q4km:Q4_K_M",
        name: "Spark-X2.6 4B (Q4_K_M)",
        source_url: "https://huggingface.co/xhtoken/Spark-X2.6-4B-GGUF",
      }),
    ).toHaveAttribute("data-brand", "xhtoken");
    expect(
      renderBrandTile({
        family: "other",
        id: "ling-3.0-tiny:Q4_K_M",
        name: "Ling 3.0 Tiny 7.9B-A1.3B (Q4_K_M)",
        source_url: "https://huggingface.co/inclusionAI/Ling-3.0-Tiny-GGUF",
      }),
    ).toHaveAttribute("data-brand", "inclusionai");
    expect(
      renderBrandTile({
        family: "qwen",
        id: "inkling-2-mini:UD-Q4_K_M",
        name: "Inkling 2 Mini (UD-Q4_K_M)",
        source_url: "https://huggingface.co/thinkingmachines/Inkling-2-Mini",
      }),
    ).toHaveAttribute("data-brand", "thinkingmachines");

    const familyCases = [
      ["claude", "claude"],
      ["deepseek", "deepseek"],
      ["gemma", "gemma"],
      ["glm", "glm"],
      ["grok", "grok"],
      ["kimi", "kimi"],
      ["llama", "meta"],
      ["mistral", "mistral"],
      ["openai", "openai"],
      ["phi", "phi"],
      ["qwen", "qwen"],
    ] as const;
    for (const [family, expectedBrand] of familyCases) {
      expect(
        renderBrandTile({
          family,
          id: `${family}-demo:Q4_K_M`,
          name: `${family} demo (Q4_K_M)`,
          source_url: "https://huggingface.co/unsloth/demo-GGUF",
        }),
      ).toHaveAttribute("data-brand", expectedBrand);
    }

    expect(
      renderBrandTile({
        family: "other",
        id: "custom-model:Q4_K_M",
        name: "Custom Model (Q4_K_M)",
        source_url: "https://huggingface.co/constructor/Custom-Model-GGUF",
      }),
    ).toHaveAttribute("data-brand", "default");
  });
});
