import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { WorkspaceDoc } from "../../src/collab/workspace-doc";
import { JsonWorkbench } from "../../src/components/json/JsonWorkbench";
import { JsonCompareView } from "../../src/components/json/JsonCompareView";

describe("JsonWorkbench & JSON UI components", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", {
      ...window.navigator,
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
    if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }

    if (typeof CSS === "undefined") {
      vi.stubGlobal("CSS", {
        escape: (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, "\\$&"),
      });
    } else if (typeof CSS.escape !== "function") {
      CSS.escape = (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    }
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function createSampleWorkspace(initialJson?: string): {
    wsDoc: WorkspaceDoc;
    docId: string;
    ytext: Y.Text;
    awareness: Awareness;
  } {
    const wsDoc = new WorkspaceDoc();
    const content =
      initialJson ??
      JSON.stringify(
        {
          service: "collab-ws",
          version: 1,
          users: [
            { name: "Alice", age: 30, active: true },
            { name: "Bob", age: 24, active: false },
          ],
        },
        null,
        2,
      );
    const docId = wsDoc.createDocument("data.json", "json", content);
    const ytext = wsDoc.getDocumentText(docId)!;
    const awareness = new Awareness(wsDoc.ydoc);
    return { wsDoc, docId, ytext, awareness };
  }

  it("switches between Code, Tree, and Table views rendering nodes and rows from Y.Text", () => {
    const { wsDoc, docId, awareness } = createSampleWorkspace();
    render(
      <JsonWorkbench
        workspaceDoc={wsDoc}
        docId={docId}
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    // Default Code view renders CodeMirror editor
    expect(screen.getByRole("button", { name: /^code$/i })).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector(".cm-editor")).toBeInTheDocument();

    // Switch to Tree view
    fireEvent.click(screen.getByRole("button", { name: /^tree$/i }));
    expect(screen.getByRole("button", { name: /^tree$/i })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("service")).toBeInTheDocument();
    expect(screen.getByText('"collab-ws"')).toBeInTheDocument();

    // Switch to Table view
    fireEvent.click(screen.getByRole("button", { name: /^table$/i }));
    expect(screen.getByRole("button", { name: /^table$/i })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("Bob")).toBeInTheDocument();
  });

  it("shows non-destructive Repair banner in Tree and Table for broken JSON and 1-click Repair fixes Y.Text (Review Focus #4)", () => {
    const broken = '{ "a": 1, }';
    const { wsDoc, docId, ytext, awareness } = createSampleWorkspace(broken);

    render(
      <JsonWorkbench
        workspaceDoc={wsDoc}
        docId={docId}
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    // Tree view should not crash and must not overwrite Y.Text
    fireEvent.click(screen.getByRole("button", { name: /^tree$/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/invalid json/i);
    expect(ytext.toString()).toBe(broken);

    // Table view should also show the non-destructive Repair banner without throwing
    fireEvent.click(screen.getByRole("button", { name: /^table$/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/invalid json/i);
    expect(ytext.toString()).toBe(broken);

    // Clicking Repair JSON fixes Y.Text
    const repairButtons = screen.getAllByRole("button", { name: /repair json/i });
    fireEvent.click(repairButtons[repairButtons.length - 1]);

    expect(() => JSON.parse(ytext.toString())).not.toThrow();
    expect(JSON.parse(ytext.toString())).toEqual({ a: 1 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("edits a value in JsonTreeView and a cell in JsonTableView, mutating Y.Text at that path", () => {
    const { wsDoc, docId, ytext, awareness } = createSampleWorkspace();
    render(
      <JsonWorkbench
        workspaceDoc={wsDoc}
        docId={docId}
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    // Tree view edit: change `version` from 1 to 2
    fireEvent.click(screen.getByRole("button", { name: /^tree$/i }));
    const editBtn = screen.getByRole("button", { name: /edit value at \$\.version/i });
    fireEvent.click(editBtn);

    const treeInput = screen.getByLabelText(/value input for \$\.version/i);
    fireEvent.change(treeInput, { target: { value: "2" } });
    fireEvent.keyDown(treeInput, { key: "Enter" });

    expect(JSON.parse(ytext.toString()).version).toBe(2);

    // Table view edit: change Alice's age from 30 to 31
    fireEvent.click(screen.getByRole("button", { name: /^table$/i }));
    const cellEditBtn = screen.getByRole("button", { name: /edit cell row 0 column age/i });
    fireEvent.click(cellEditBtn);

    const cellInput = screen.getByLabelText(/cell input row 0 column age/i);
    fireEvent.change(cellInput, { target: { value: "31" } });
    fireEvent.keyDown(cellInput, { key: "Enter" });

    expect(JSON.parse(ytext.toString()).users[0].age).toBe(31);
  });

  it("runs filter(...) query in JsonQueryDrawer and Open as New Document invokes onCreateDocFromResult", () => {
    const itemsOnly = JSON.stringify(
      [
        { name: "Alice", age: 30, active: true },
        { name: "Bob", age: 24, active: false },
      ],
      null,
      2,
    );
    const { wsDoc, docId, awareness } = createSampleWorkspace(itemsOnly);
    const onCreateDocFromResult = vi.fn();

    render(
      <JsonWorkbench
        workspaceDoc={wsDoc}
        docId={docId}
        awareness={awareness}
        readOnly={false}
        theme="dark"
        onCreateDocFromResult={onCreateDocFromResult}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^query$/i }));
    const queryInput = screen.getByLabelText(/json query/i);
    fireEvent.change(queryInput, { target: { value: "filter(.active == true)" } });
    fireEvent.click(screen.getByRole("button", { name: /^run query$/i }));

    expect(screen.getByText(/1 item/i)).toBeInTheDocument();

    const openBtn = screen.getByRole("button", { name: /open as new document/i });
    fireEvent.click(openBtn);

    expect(onCreateDocFromResult).toHaveBeenCalledTimes(1);
    const [suggestedName, formatted] = onCreateDocFromResult.mock.calls[0];
    expect(suggestedName).toMatch(/\.json$/);
    expect(JSON.parse(formatted)).toEqual([{ name: "Alice", age: 30, active: true }]);
  });

  it("validates against a bound JSON Schema and applies semantic diffs per path in JsonCompareView", async () => {
    const { wsDoc, docId, ytext, awareness } = createSampleWorkspace(
      JSON.stringify({ name: "Alice", age: "not-a-number" }, null, 2),
    );
    const schemaId = wsDoc.createDocument(
      "user.schema.json",
      "json",
      JSON.stringify(
        {
          type: "object",
          properties: {
            name: { type: "string" },
            age: { type: "number" },
          },
          required: ["name", "age"],
        },
        null,
        2,
      ),
    );
    const rightId = wsDoc.createDocument(
      "target.json",
      "json",
      JSON.stringify({ name: "Alice", age: 30 }, null, 2),
    );

    render(
      <JsonWorkbench
        workspaceDoc={wsDoc}
        docId={docId}
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    // Schema Drawer
    fireEvent.click(screen.getByRole("button", { name: /^schema$/i }));
    const schemaSelect = screen.getByLabelText(/bound schema document/i);
    fireEvent.change(schemaSelect, { target: { value: schemaId } });

    await waitFor(() => {
      expect(screen.getByText(/must be number/i)).toBeInTheDocument();
    });

    // Compare Drawer
    fireEvent.click(screen.getByRole("button", { name: /^compare$/i }));
    const rightDocSelect = screen.getByLabelText(/compare target document/i);
    fireEvent.change(rightDocSelect, { target: { value: rightId } });

    const applyBtn = screen.getByRole("button", { name: /^apply$/i });
    fireEvent.click(applyBtn);

    expect(JSON.parse(ytext.toString())).toEqual({ name: "Alice", age: 30 });
  });

  it("enforces Viewer readOnly mode: disables mutations while keeping View switch, Query, Compare, and Copy/Download active", () => {
    const broken = '{ "a": 1, }';
    const { wsDoc, docId, ytext, awareness } = createSampleWorkspace(broken);
    const onCreateDocFromResult = vi.fn();

    render(
      <JsonWorkbench
        workspaceDoc={wsDoc}
        docId={docId}
        awareness={awareness}
        readOnly={true}
        theme="dark"
        onCreateDocFromResult={onCreateDocFromResult}
      />,
    );

    // CodeMirror editor is non-editable in Viewer readOnly mode
    const cmContent = document.querySelector(".cm-content");
    expect(cmContent).toHaveAttribute("contenteditable", "false");

    // Toolbar mutating buttons disabled
    expect(screen.getByRole("button", { name: /^format$/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^minify$/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^repair$/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /sort keys/i })).toBeDisabled();

    // Copy & Download remain active
    const copyBtn = screen.getByRole("button", { name: /^copy$/i });
    expect(copyBtn).toBeEnabled();
    fireEvent.click(copyBtn);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(broken);
    expect(screen.getByRole("button", { name: /^download$/i })).toBeEnabled();

    // View switching remains active; Repair banner button in Tree is disabled
    fireEvent.click(screen.getByRole("button", { name: /^tree$/i }));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /repair json/i })).toBeDisabled();

    // Fix Y.Text externally to verify Tree/Table inline editors & Query/Compare readOnly behavior
    act(() => {
      wsDoc.ydoc.transact(() => {
        ytext.delete(0, ytext.length);
        ytext.insert(0, JSON.stringify([{ name: "Alice", active: true }], null, 2));
      });
    });

    // Tree inline editor disabled
    expect(screen.getByRole("button", { name: /edit value at \$\[0\]\.name/i })).toBeDisabled();

    // Table inline editor disabled
    fireEvent.click(screen.getByRole("button", { name: /^table$/i }));
    expect(screen.getByRole("button", { name: /edit cell row 0 column name/i })).toBeDisabled();

    // Query execution remains active, mutating Replace/Open buttons disabled
    fireEvent.click(screen.getByRole("button", { name: /^query$/i }));
    const queryInput = screen.getByLabelText(/json query/i);
    fireEvent.change(queryInput, { target: { value: "filter(.active == true)" } });
    const runBtn = screen.getByRole("button", { name: /^run query$/i });
    expect(runBtn).toBeEnabled();
    fireEvent.click(runBtn);
    expect(screen.getByText(/1 item/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /copy result/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /replace active document/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /open as new document/i })).toBeDisabled();

    // Compare view keeps target selection active while Apply is disabled
    const rightId = wsDoc.createDocument(
      "other.json",
      "json",
      JSON.stringify([{ name: "Bob", active: false }]),
    );
    const { container } = render(
      <JsonCompareView workspaceDoc={wsDoc} leftDocId={docId} readOnly={true} />,
    );
    const selects = container.querySelectorAll("select");
    expect(selects.length).toBeGreaterThan(0);
    fireEvent.change(selects[0], { target: { value: rightId } });
    const applyButtons = screen.getAllByRole("button", { name: /^apply$/i });
    for (const btn of applyButtons) {
      expect(btn).toBeDisabled();
    }
  });

  it("renders a vertical resizable PanelGroup and resize handle while a bottom tool drawer is open", () => {
    const { wsDoc, docId, awareness } = createSampleWorkspace();
    const { container } = render(
      <JsonWorkbench
        workspaceDoc={wsDoc}
        docId={docId}
        awareness={awareness}
        readOnly={false}
        theme="dark"
      />,
    );

    // Closed initially: no resize separator
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();

    // Open Query drawer: vertical PanelGroup + resize handle appear
    fireEvent.click(screen.getByRole("button", { name: /^query$/i }));
    expect(container.querySelector('[data-panel-group-direction="vertical"]')).toBeInTheDocument();
    expect(screen.getByRole("separator", { name: /resize json tool drawer/i })).toBeInTheDocument();

    // Switch to Schema and Compare: resize handle remains mounted
    fireEvent.click(screen.getByRole("button", { name: /^schema$/i }));
    expect(screen.getByRole("separator", { name: /resize json tool drawer/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^compare$/i }));
    expect(screen.getByRole("separator", { name: /resize json tool drawer/i })).toBeInTheDocument();

    // Toggle active drawer closed: resize handle unmounts
    fireEvent.click(screen.getByRole("button", { name: /^compare$/i }));
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
  });
});
