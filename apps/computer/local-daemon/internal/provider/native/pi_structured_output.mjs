import { readFileSync } from "node:fs";

const { schema, reasoning_budget_tokens: budget } = JSON.parse(
  readFileSync(new URL("./structured.json", import.meta.url), "utf8"),
);

export default function registerStructuredOutputExtension(pi) {
  pi.on("before_provider_request", (event) => {
    if (!event?.payload || typeof event.payload !== "object") {
      return undefined;
    }
    return {
      ...event.payload,
      ...(budget ? { reasoning_budget_tokens: budget } : {}),
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema,
        },
      },
    };
  });
}
