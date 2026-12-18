// Delivers a harness event (an `emit-<id>` button of `EventApp.tsx`) by typing its id into the harness's `emit-bus` field.
// Since NSH 0.10 a press cannot reach a button under an open `<Dialog>`/`<Popover>` backdrop (`ERR_NSH_TEST_COVERED`), while a
// core event may well arrive while a dialog is open (that is what the test checks): the field is outside the hit test.
// A test with nothing open keeps pressing the button.
import type { openTestApp } from "../test/testCore";

type App = Awaited<ReturnType<typeof openTestApp>>;

export async function emitEvent(app: App, id: string): Promise<void> {
  await app.type("id:emit-bus", id.replace(/^(id:)?emit-/u, ""));
  await app.submit("id:emit-bus");
}
