import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AppHelp } from "./AppHelp";

afterEach(() => {
  vi.unstubAllGlobals();
});

function open() {
  const showModal = vi.fn(function (this: HTMLDialogElement) {
    this.open = true;
  });
  HTMLDialogElement.prototype.showModal = showModal;
  fireEvent.click(screen.getByRole("button", { name: "Help" }));
  expect(showModal).toHaveBeenCalledOnce();
  return screen.getByRole("dialog", { name: "Triangulator help" });
}

test("shows the collector's version in the top bar and in Help", async () => {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ version: "v9-3-gabc" }));
  vi.stubGlobal("fetch", fetchMock);
  render(<AppHelp />);
  expect((await screen.findByTitle("Triangulator version")).textContent).toBe(
    "v9-3-gabc",
  );
  expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(["/api/version"]);
  expect(open().textContent).toContain("Versionv9-3-gabc");
});

test("Help opens and says so when the version is not available", () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(Error("x")));
  render(<AppHelp />);
  expect(screen.queryByTitle("Triangulator version")).toBeNull();
  expect(open().textContent).toContain("VersionNot available");
});
