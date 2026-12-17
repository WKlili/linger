import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ModelBrandIcon } from "./local-model-brand-icon";
import type { LocalModel } from "./local-models-queries";
import { localModel } from "./local-models-test-support";

function brandOf(fields: Pick<LocalModel, "id"> & Partial<LocalModel>) {
  const { container } = render(
    <ModelBrandIcon model={localModel({ name: fields.id, ...fields })} />,
  );
  return container.querySelector("[data-brand]")?.getAttribute("data-brand");
}

describe("ModelBrandIcon", () => {
  it.each([
    [
      "minicpm5-15b-a2.5b:Q4_K_M",
      "https://huggingface.co/bartowski/x",
      "openbmb",
    ],
    ["nanbeige4.3-3b:Q4_K_M", "https://huggingface.co/Nanbeige/x", "nanbeige"],
    [
      "nemotron-3-nano-30b-a3b:Q4_K_M",
      "https://huggingface.co/unsloth/x",
      "nvidia",
    ],
    ["lfm2.5-24b-a2b:Q4_K_M", "https://huggingface.co/LiquidAI/x", "liquidai"],
    [
      "underdog-saluki-27b:Q4_K_M",
      "https://huggingface.co/ConwayResearch/x",
      "loyalai",
    ],
    [
      "swift-qwen4-35b-a3b-gsq-iq3s:IQ3_S",
      "https://huggingface.co/ukisai/x",
      "ukisai",
    ],
    [
      "qwen3.8-27b-gsq-iq2s:IQ2_S",
      "https://huggingface.co/ISTA-DASLab/x",
      "qwen",
    ],
  ])("marks %s with its publisher", (id, sourceURL, brand) => {
    expect(brandOf({ id, family: "other", source_url: sourceURL })).toBe(brand);
  });

  it("marks a fine-tune with its publisher even when its family is its base model's", () => {
    expect(
      brandOf({ id: "ternary-bonsai-2.5-27b:PTQ1_0-mtp", family: "qwen" }),
    ).toBe("prismml");
  });

  it("marks a model by its Hugging Face publisher when its id names none", () => {
    expect(
      brandOf({
        id: "future-model:Q4_K_M",
        family: "other",
        source_url: "https://huggingface.co/nvidia/x",
      }),
    ).toBe("nvidia");
  });
});
