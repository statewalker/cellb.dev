// A small Matrix web client on matrix-js-sdk: register or log in on any homeserver, list the
// rooms, create one (with an invite), accept invites, read the timeline as /sync brings it and
// send messages. The tests drive it as two users in two tabs (test/browser/); it is usable by
// hand as well. `?hs=<url>` fills the homeserver (default: this origin).
import {
  ClientEvent,
  createClient,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  RoomEvent,
} from "matrix-js-sdk";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const hsInput = $<HTMLInputElement>("hs");
hsInput.value = new URLSearchParams(location.search).get("hs") ?? location.origin;

let client: MatrixClient | undefined;
let current: string | undefined;

$<HTMLFormElement>("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const how = ((e as SubmitEvent).submitter as HTMLButtonElement | null)?.value ?? "login";
  $("login-error").textContent = "";
  try {
    await signIn(how as "register" | "login");
  } catch (err) {
    $("login-error").textContent = String((err as Error)?.message ?? err);
  }
});

async function signIn(how: "register" | "login") {
  const baseUrl = hsInput.value.replace(/\/$/, "");
  const username = $<HTMLInputElement>("user").value;
  const password = $<HTMLInputElement>("password").value;
  const anon = createClient({ baseUrl });
  const creds =
    how === "register"
      ? await anon.registerRequest({ username, password, auth: { type: "m.login.dummy" } })
      : await anon.loginRequest({
          type: "m.login.password",
          identifier: { type: "m.id.user", user: username },
          password,
        });
  const mx = createClient({
    baseUrl,
    accessToken: creds.access_token,
    userId: creds.user_id,
    deviceId: creds.device_id,
  });
  client = mx;
  mx.on(RoomEvent.Timeline, (_event: MatrixEvent, room?: Room) => {
    if (room?.roomId === current) renderTimeline();
    renderRooms();
  });
  mx.on(ClientEvent.Room, () => renderRooms());
  mx.on(RoomEvent.MyMembership, () => renderRooms());
  // A room can arrive in one sync and its name or state in the next: redraw after each.
  mx.on(RoomEvent.Name, () => render());
  mx.on(ClientEvent.Sync, () => render());
  const prepared = new Promise<void>((resolve, reject) => {
    mx.on(ClientEvent.Sync, (state, _prev, data) => {
      if (state === "PREPARED") resolve();
      if (state === "ERROR") reject(data?.error ?? new Error("sync failed"));
    });
  });
  await mx.startClient({ initialSyncLimit: 20 });
  await prepared;
  $("whoami").textContent = `${creds.user_id} on ${baseUrl}`;
  $("login").hidden = true;
  $("app").hidden = false;
  document.body.dataset.user = creds.user_id;
  renderRooms();
}

/** Replaces `el`'s children only when `key` changed, so a busy /sync loop leaves the DOM alone. */
function redraw(el: HTMLElement, key: string, children: () => Node[]) {
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.replaceChildren(...children());
}

function renderRooms() {
  if (!client) return;
  const rooms = client
    .getRooms()
    .filter((r) => ["join", "invite"].includes(r.getMyMembership()))
    .sort((a, b) => a.name.localeCompare(b.name));
  const key = JSON.stringify([current, rooms.map((r) => [r.roomId, r.name, r.getMyMembership()])]);
  redraw($("rooms"), key, () =>
    rooms.map((room) => {
      const li = document.createElement("li");
      li.dataset.roomId = room.roomId;
      li.dataset.membership = room.getMyMembership();
      li.setAttribute("aria-current", String(room.roomId === current));
      const name = document.createElement("span");
      name.textContent = room.name;
      li.append(name);
      if (room.getMyMembership() === "invite") {
        const join = document.createElement("button");
        join.textContent = "Join";
        join.onclick = async (ev) => {
          ev.stopPropagation();
          await guard(() => (client as MatrixClient).joinRoom(room.roomId));
          select(room.roomId);
        };
        li.append(join);
      } else li.onclick = () => select(room.roomId);
      return li;
    }),
  );
}

function render() {
  renderRooms();
  renderTimeline();
}

function select(roomId: string) {
  current = roomId;
  render();
}

function renderTimeline() {
  const room = current ? client?.getRoom(current) : undefined;
  $("room-title").textContent = room?.name ?? "No room selected";
  const events = (room?.getLiveTimeline().getEvents() ?? []).filter(
    (ev) => ev.getType() === "m.room.message",
  );
  const key = JSON.stringify(events.map((ev) => [ev.getId(), ev.status]));
  redraw($("timeline"), key, () =>
    events.map((ev) => {
      const div = document.createElement("div");
      div.className = "msg";
      div.dataset.sender = ev.getSender() ?? "";
      div.dataset.status = ev.status ?? "sent";
      const who = document.createElement("b");
      who.textContent = ev.getSender() ?? "";
      const body = document.createElement("span");
      body.className = "body";
      body.textContent = String(ev.getContent().body ?? "");
      div.append(who, body);
      return div;
    }),
  );
}

$<HTMLFormElement>("create").addEventListener("submit", async (e) => {
  e.preventDefault();
  const mx = client;
  if (!mx) return;
  const name = $<HTMLInputElement>("room-name").value;
  const invite = $<HTMLInputElement>("room-invite").value.trim();
  const res = await guard(() => mx.createRoom({ name, invite: invite ? [invite] : undefined }));
  if (!res) return;
  (e.target as HTMLFormElement).reset();
  // The room arrives with the next /sync; select it once it does.
  for (let i = 0; i < 100 && !mx.getRoom(res.room_id); i++)
    await new Promise((r) => setTimeout(r, 100));
  select(res.room_id);
});

$<HTMLFormElement>("send").addEventListener("submit", async (e) => {
  e.preventDefault();
  const [mx, roomId] = [client, current];
  if (!mx || !roomId) return;
  const input = $<HTMLInputElement>("composer");
  const body = input.value;
  input.value = "";
  await guard(() => mx.sendTextMessage(roomId, body));
});

async function guard<T>(fn: () => Promise<T>): Promise<T | undefined> {
  $("app-error").textContent = "";
  try {
    return await fn();
  } catch (err) {
    $("app-error").textContent = String((err as Error)?.message ?? err);
    return undefined;
  }
}

// Say so at once when no homeserver answers there: for the browser installation, the host tab
// (/__cellb/) must be open, as it runs the homeserver.
async function checkHomeserver() {
  const hs = hsInput.value.replace(/\/$/, "");
  const ok = await fetch(`${hs}/_matrix/client/versions`)
    .then((r) => r.ok)
    .catch(() => false);
  $("login-error").textContent = ok
    ? ""
    : hs === location.origin
      ? `No homeserver answers at ${hs}. Open the host tab (${location.origin}/__cellb/), keep it open, then reload this page.`
      : `No homeserver answers at ${hs}.`;
}
hsInput.addEventListener("change", () => void checkHomeserver());
void checkHomeserver();

document.body.dataset.ready = "true";
