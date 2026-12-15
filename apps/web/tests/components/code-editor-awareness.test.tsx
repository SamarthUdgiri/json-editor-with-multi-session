import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { CodeEditorPane } from "../../src/components/CodeEditorPane";

describe("CodeEditorPane awareness CSS sanitization", () => {
  beforeEach(() => {
    if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }
  });

  afterEach(() => {
    cleanup();
  });

  it("sanitizes malicious peer awareness user.color and user.colorLight before rendering CodeMirror selection styles", async () => {
    const doc = new Y.Doc();
    const ytext = doc.getText("doc");
    ytext.insert(0, '{"hello": "world"}');

    const localAwareness = new Awareness(doc);

    const remoteDoc = new Y.Doc();
    const remoteYText = remoteDoc.getText("doc");
    Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(doc));
    const remoteAwareness = new Awareness(remoteDoc);
    remoteAwareness.setLocalStateField("user", {
      name: "Mallory",
      color: "#000; position: fixed; inset: 0",
      colorLight: "red; background-image: url(https://invalid.test/beacon)",
    });
    remoteAwareness.setLocalStateField("cursor", {
      anchor: Y.createRelativePositionFromTypeIndex(remoteYText, 1),
      head: Y.createRelativePositionFromTypeIndex(remoteYText, 8),
    });

    const update = encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]);
    applyAwarenessUpdate(localAwareness, update, "remote");

    const { container } = render(
      <CodeEditorPane
        ytext={ytext}
        awareness={localAwareness}
        language="json"
        readOnly={false}
        theme="dark"
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".cm-ySelectionCaret")).toBeInTheDocument();
    });

    const caret = container.querySelector(".cm-ySelectionCaret") as HTMLElement;
    const caretStyle = caret.getAttribute("style") ?? "";
    expect(caretStyle).not.toContain("position");
    expect(caretStyle).not.toContain("inset");
    expect(caretStyle).toMatch(/background-color:\s*#[0-9a-fA-F]{6}/);

    const selection = container.querySelector(".cm-ySelection") as HTMLElement | null;
    if (selection) {
      const selStyle = selection.getAttribute("style") ?? "";
      expect(selStyle).not.toContain("url(");
      expect(selStyle).not.toContain("background-image");
      expect(selStyle).not.toContain("red");
      expect(selStyle).toMatch(/background-color:\s*(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|rgba\()/);
    }
  });
});
