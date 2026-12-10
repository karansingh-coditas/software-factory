/**
 * Drives the real UI in headless Chrome over the DevTools protocol (no extra dependencies), the way a
 * person would: fill the form, answer a question, edit a commit, approve, confirm and push, accept an
 * escalation. Takes a screenshot after each step. Run against `npm run web:demo`.
 *
 *   tsx apps/server/dev/ui-journey.ts <demo-home> <screenshot-dir> [chrome-path]
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [home, outDir, chromePath = "C:/Program Files/Google/Chrome/Application/chrome.exe"] = process.argv.slice(2);
if (!home || !outDir) throw new Error("usage: ui-journey.ts <demo-home> <screenshot-dir> [chrome-path]");
const demo = JSON.parse(readFileSync(join(home, "demo.json"), "utf8")) as { url: string; repo: string; ids: Record<string, string> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const port = 9333;

async function main() {
  const chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "sf-chrome-"))}`,
    "--window-size=1400,1100", "--no-first-run", "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore" });
  try {
    let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
    for (let i = 0; i < 50 && !targets.some((t) => t.type === "page"); i++) {
      await sleep(200);
      targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json() as Promise<typeof targets>).catch(() => []);
    }
    const ws = new WebSocket(targets.find((t) => t.type === "page")!.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    let seq = 0;
    const pending = new Map<number, (v: { result?: unknown; error?: { message: string } }) => void>();
    ws.addEventListener("message", (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)!(msg);
        pending.delete(msg.id);
      }
    });
    const send = <T = any>(method: string, params: object = {}): Promise<T> =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, (r) => (r.error ? reject(new Error(`${method}: ${r.error.message}`)) : resolve(r.result as T)));
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async <T = unknown>(expr: string): Promise<T> => {
      const r = await send<{ result: { value: T }; exceptionDetails?: { text: string } }>("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.text}: ${expr.slice(0, 120)}`);
      return r.result.value;
    };
    const waitForText = async (text: string, timeoutMs = 60_000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (await evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(text)})`)) return;
        await sleep(250);
      }
      throw new Error(`Timed out waiting for "${text}"`);
    };
    const click = (label: string, mode: "prefix" | "exact" | "includes" = "prefix") =>
      evaluate(`(() => {
        const t = (x) => x.innerText.replace(/\\s+/g, " ").trim();
        const want = ${JSON.stringify(label)};
        const b = [...document.querySelectorAll("button")].find((x) =>
          ${JSON.stringify(mode)} === "exact" ? t(x) === want : ${JSON.stringify(mode)} === "includes" ? t(x).includes(want) : t(x).startsWith(want));
        if (!b) throw new Error("no button " + ${JSON.stringify(label)});
        if (b.disabled) throw new Error("button disabled: " + ${JSON.stringify(label)});
        b.click();
      })()`);
    // React controlled inputs: set through the native setter, then fire an input event.
    const type = (selector: string, value: string) =>
      evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error("no element " + ${JSON.stringify(selector)});
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const shot = async (name: string) => {
      await sleep(400);
      const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(outDir!, `${name}.png`), Buffer.from(data, "base64"));
      console.log(`screenshot ${name}`);
    };
    const go = async (hash: string) => {
      await send("Page.navigate", { url: `${demo.url}/#${hash}` });
      await sleep(600);
    };

    // 1. New run from the form, with a task that makes the factory ask a question.
    await go("/new");
    await waitForText("Start a run");
    await type('input[placeholder^="https://"]', demo.repo);
    await type("textarea", "[ask] Customers need refunds for cancelled orders, with a refund notification.");
    await click("Start run");
    await waitForText("The factory needs your input");
    await shot("j1-question");

    // 2. Answer (recommended option is preselected) → follow-up run → commit plan.
    await click("Continue with these answers");
    await waitForText("Review the commits, then approve");
    await shot("j2-commit-plan");

    // 3. Edit the commit subject, approve.
    await type('input[aria-label="C1 subject"]', "feat(refunds): add refund amount formatting");
    await click("Approve & create");
    await waitForText("Committed. Push when ready");
    await shot("j3-committed");

    // 4. Confirm by typing the branch name, push.
    const branch = await evaluate<string>(`document.querySelector('input[spellcheck="false"]').placeholder`);
    await click("Push branch").catch((e: Error) => console.log(`(expected) ${e.message}`)); // disabled until typed
    await type('input[spellcheck="false"]', branch);
    await click("Push branch");
    await waitForText("was pushed to");
    await shot("j4-pushed");
    console.log(`pushed ${branch}`);

    // 5. Escalated run: accept as-is → commit plan.
    await go(`/runs/${demo.ids.escalated}`);
    await waitForText("Escalated: a human decision is needed");
    await shot("j5-escalated");
    await click("Accept the change as-is");
    await waitForText("Review the commits, then approve");
    await shot("j6-accepted");

    // 6. Archive the pushed run from its page, find it in the Archive tab, restore it.
    await go(`/runs/${demo.ids.pushed}`);
    await waitForText("was pushed to");
    await click("Archive", "exact"); // the run page's button
    await waitForText("Restore to runs");
    await evaluate(`[...document.querySelectorAll(".segmented button")][1].click()`); // sidebar "Archive" tab
    await waitForText("Archived ");
    await shot("j7-archive-tab");
    await click("Restore to runs");
    await waitForText("Archive");
    await evaluate(`new Promise((r) => setTimeout(r, 4500))`); // sidebar refresh interval
    const archivedCount = await evaluate<string>(`[...document.querySelectorAll(".segmented button")][1].innerText`);
    if (!/Archive\s*0/.test(archivedCount)) throw new Error(`expected an empty archive after restore, got "${archivedCount}"`);

    // 7. Bulk-archive every finished run (the confirm dialog is accepted automatically).
    await evaluate(`[...document.querySelectorAll(".segmented button")][0].click()`); // sidebar "Runs" tab
    await evaluate(`window.confirm = () => true`);
    await click("finished run", "includes");
    await evaluate(`new Promise((r) => setTimeout(r, 4500))`);
    await waitForText("Restore to runs"); // the open (now archived) run's page updated itself
    await shot("j8-bulk-archived");
    const counts = await evaluate<string>(`[...document.querySelectorAll(".segmented button")].map((b) => b.innerText).join(" | ")`);
    console.log(`sidebar after bulk archive: ${counts}`);
    ws.close();
    console.log("JOURNEY OK");
  } finally {
    chrome.kill();
  }
}

main().catch((e) => {
  console.error(`JOURNEY FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
