import { afterEach, describe, expect, it } from "vitest";

import {
  folderIdForNewNote,
  resetSidebarNotes,
  useSidebarNotes,
} from "./note-filter";

describe("sidebar note filter", () => {
  afterEach(() => {
    resetSidebarNotes();
  });

  it("inherits a folder only while a folder view is active", () => {
    expect(folderIdForNewNote(null)).toBeUndefined();
    expect(folderIdForNewNote("")).toBe("");
    expect(folderIdForNewNote("CS 101")).toBe("CS 101");
  });

  it("keeps grouping and sort independent of the folder filter", () => {
    useSidebarNotes.getState().setGroupBy("folder");
    useSidebarNotes.getState().setSortOrder("oldest");
    useSidebarNotes.getState().setView("CS 101");
    useSidebarNotes.getState().setView(null);

    expect(useSidebarNotes.getState()).toMatchObject({
      folderFilter: null,
      groupBy: "folder",
      sortOrder: "oldest",
    });
  });
});
