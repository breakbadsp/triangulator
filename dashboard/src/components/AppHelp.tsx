import { useEffect, useRef, useState } from "react";
import { getJson } from "../api/client";
import type { VersionResponse } from "../api/types";

/** The version of the running collector, and help for the whole application. */
export function AppHelp() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [version, setVersion] = useState("");
  useEffect(() => {
    const request = new AbortController();
    // One request per page load: the collector binary contains this page.
    getJson<Partial<VersionResponse>>("/api/version", request.signal)
      .then((reply) => {
        setVersion(reply.version ?? "");
      })
      .catch(() => {
        // The error banner already reports a collector that does not answer.
      });
    return () => {
      request.abort();
    };
  }, []);
  return (
    <span className="app-help">
      {version && (
        <span id="app-version" title="Triangulator version">
          {version}
        </span>
      )}
      <button
        id="app-help"
        type="button"
        aria-haspopup="dialog"
        onClick={() => {
          dialog.current?.showModal();
        }}
      >
        Help
      </button>
      <dialog
        ref={dialog}
        className="app-help-dialog"
        aria-labelledby="app-help-title"
      >
        <h2 id="app-help-title">Triangulator help</h2>
        <p>
          Triangulator watches Linux processes while they run. It shows their
          CPU, threads, memory and sockets, and points out problems.
        </p>
        <ul>
          <li>
            <strong>Find a problem.</strong> The Targets page lists each
            monitored process with its current assessment. Select a tile to open
            its dashboard.
          </li>
          <li>
            <strong>Look closer.</strong> On a dashboard, select a graph, a
            finding or a thread to see its details.
          </li>
          <li>
            <strong>Look back.</strong> Open Timeline to see an earlier moment.
            “Back to live” returns to the present.
          </li>
          <li>
            <strong>Check a source.</strong> The “i” button of a section says
            where its values come from.
          </li>
        </ul>
        <h3>Keyboard</h3>
        <ul>
          <li>
            <kbd>/</kbd> finds a thread on a dashboard.
          </li>
          <li>
            <kbd>Alt</kbd> and an arrow key move the selected tile on the
            Targets page.
          </li>
          <li>
            <kbd>Esc</kbd> closes help and details.
          </li>
        </ul>
        <h3>Version</h3>
        <p>
          <code>{version || "Not available"}</code>
        </p>
        <p className="muted">
          The collector and this page. The part after <code>-g</code> is the Git
          commit. The sampler writes its own version to its log.
        </p>
        <div className="dialog-actions">
          <button
            type="button"
            onClick={() => {
              dialog.current?.close();
            }}
          >
            Close
          </button>
        </div>
      </dialog>
    </span>
  );
}
