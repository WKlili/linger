import { expect, it } from "vitest";
import { figmaTarget } from "./connector-figma.js";

it.each([
  ["I12740:17806;12740:17793", "I12740:17806;12740:17793"],
  ["I5666-180910;1-10515;1-10336", "I5666:180910;1:10515;1:10336"],
  ["1-2", "1:2"],
])(
  "keeps the complete instance path in the selected node %s",
  (linkId, nodeId) => {
    const url = new URL("https://www.figma.com/design/FileKey/Components");
    url.searchParams.set("node-id", linkId);
    expect(figmaTarget(url.href)).toEqual({ fileKey: "FileKey", nodeId });
  },
);

it.each([
  "I1:2",
  "I1-2",
  "1:2;3:4",
  "I1:2;",
  "I1:2;;3:4",
  "1:2,3:4",
  "1:2/3:4",
])("rejects an incomplete or multiple-node target %s", (nodeId) => {
  const url = new URL("https://www.figma.com/design/FileKey/Components");
  url.searchParams.set("node-id", nodeId);
  expect(() => figmaTarget(url.href)).toThrow();
});
