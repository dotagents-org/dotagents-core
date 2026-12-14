import assert from "node:assert/strict";
import { test } from "node:test";
import { saveMachine } from "../../core/machine/machine-state.ts";
import { peerInvocation } from "../../core/machine/peer.ts";
import "../helpers.ts"; // isolates the state folder

// What the switch, the sessions list and the doctor ran on the other side before they shared one builder.
const HOME = "\\\\wsl.localhost\\Ubuntu-24.04\\home\\ana";

test("from Windows, the line runs in an interactive login bash of the distro that install found", () => {
  assert.deepEqual(peerInvocation("dotagents switch ana --here --expect a1", HOME, "win32"), {
    command: "wsl.exe",
    args: ["-d", "Ubuntu-24.04", "-e", "bash", "-lic", "dotagents switch ana --here --expect a1"],
  });
});

test("from Windows, without a known distro the default one runs it", () => {
  assert.deepEqual(peerInvocation("dotagents sessions --running", "", "win32"), {
    command: "wsl.exe",
    args: ["-e", "bash", "-lic", "dotagents sessions --running"],
  });
});

test("from WSL, the line runs in PowerShell from C:", () => {
  assert.deepEqual(peerInvocation("dotagents sessions --running", HOME, "linux"), {
    command: "powershell.exe",
    args: ["-NoProfile", "-Command", "dotagents sessions --running"],
    cwd: "/mnt/c",
  });
});

test("from Windows, without peerHome the distro comes from the machine state install wrote", () => {
  saveMachine({ peer: { name: "WSL", home: HOME, nativeHome: "/home/ana" } });
  try {
    assert.deepEqual(peerInvocation("dotagents sessions --running", undefined, "win32"), {
      command: "wsl.exe",
      args: ["-d", "Ubuntu-24.04", "-e", "bash", "-lic", "dotagents sessions --running"],
    });
  } finally {
    saveMachine({});
  }
});
