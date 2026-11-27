// Hyprland's command socket ($XDG_RUNTIME_DIR/hypr/<instance>/.socket.sock), as hyprctl talks to
// it, without a process each time: what a tab dragged out of a window needs 60 times a second (the
// pointer, its floating tab moved there).

const socketPath = () => {
  const sig = Deno.env.get("HYPRLAND_INSTANCE_SIGNATURE"), run = Deno.env.get("XDG_RUNTIME_DIR");
  return sig && run ? `${run}/hypr/${sig}/.socket.sock` : null;
};

/** Hyprland's answer to `command` ("j/cursorpos", "dispatch …", "eval …"): its text; null without Hyprland. */
export async function hypr(command) {
  const path = socketPath();
  if (!path) return null;
  let conn;
  try {
    conn = await Deno.connect({ transport: "unix", path });
    await conn.write(new TextEncoder().encode(command));
    let out = "";
    const buf = new Uint8Array(65536), dec = new TextDecoder();
    for (let n; (n = await conn.read(buf)) !== null;) out += dec.decode(buf.subarray(0, n), { stream: true });
    return out;
  } catch {
    return null;
  } finally {
    try {
      conn?.close();
    } catch { /* closed */ }
  }
}

/** Its JSON answer to `command` (without "j/"), or null. */
export async function hyprJson(command) {
  try {
    return JSON.parse((await hypr(`j/${command}`)) ?? "");
  } catch {
    return null;
  }
}
