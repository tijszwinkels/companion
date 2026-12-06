# Linked desktop (experimental)

A Companion listener that runs on a server without a desktop
(`--headless`) can use another computer's desktop for two things: the
screenshot of the window in front, taken when you stop speaking, and typing
dictated text ("insert …", "enter …") into the application in front. That
other computer is the **device**, for example your laptop. Everything else
works as without a desktop: you listen through a paired browser ("Listen
here"), and conversations, widgets and agents run on the server.

**Experimental.** It has been tested against a stand-in device only, never
against a real Hyprland desktop. It does **not** check that the browser you
speak into and the linked device are the same computer: there is one link,
and speech from any paired browser takes its screenshot from, and types on,
the linked device. Binding a browser to its device is a later step.

The rule (what you see in each case, connected and not connected) is in the
[desktop protocol](../../src/desktop/README.md#linked-desktop).

## How it connects

```text
device                                          server
──────                                          ──────
companion-link.service ── ssh -R ─────────────▶ sshd
  (outgoing; holds the forward)                   127.0.0.1:22022 ─┐
                                                                   │ forward
sshd 127.0.0.1:22 ◀───────────────────────────────────────────────┘
  └─ forced command: companion-link-entry ◀── listener: ssh companion-device WORD
       └─ hyprctl, grim, wtype
```

- A user service on the device holds one outgoing SSH connection to the
  server, with a reverse forward: a port on the server's loopback (22022
  here) leads back to the device's SSH server. The device opens no port to
  the outside, and its SSH server only needs to listen on its own loopback.
- The listener connects to that port with its own key and keeps one shared
  connection open. Each screenshot or typing step is one short request
  through it. If the link drops, the listener says so in its log and tries
  again by itself every few seconds.
- On the device, the listener's key may run only `companion-link-entry`,
  through a forced command in `authorized_keys`. The script accepts a
  handful of fixed requests (below), checks every value, and runs the
  desktop program in your graphical session. Everything else is refused. The
  key does not give the server a shell on the device.
- **Stopping the service cuts all access at once. Removing the key line
  switches it off for good.**

## What the server can do through the link

The link gives the server exactly these requests, and nothing else:

| Request        | Runs on the device                                    |
| -------------- | ----------------------------------------------------- |
| `activewindow` | `hyprctl -j activewindow`                             |
| `monitors`     | `hyprctl -j monitors`                                 |
| `screenshot`   | `grim -t png -s SCALE -g "X,Y WxH" -` (one rectangle) |
| `type`         | `wtype -d 1 -- TEXT`                                  |
| `key-return`   | `wtype -k Return`                                     |
| `hold`         | nothing; keeps the shared connection open             |

That is still a lot. Whoever controls the listener's account on the server can, while
the service runs: read the title and application of the window in front,
take a screenshot of any rectangle of your screen, type text into whatever
window has focus and press Enter. If a terminal has focus, typed text plus
Enter runs a command as you. Link a device only to a server whose account you
trust as much as someone sitting at your keyboard, and stop the service when
you do not need it.

**The rule for text.** SSH joins a command's words into one string that a
shell on the device parses. So the command the listener sends is always
exactly one word from the table above. Every value travels on standard
input instead: the screenshot rectangle as one line of numbers, the text to
type as its length in bytes on one line followed by exactly those bytes.
The listener checks each value before sending, and the entry script checks
it again against a fixed pattern before passing it to the program as one
argument. Nothing is evaluated, split or used as a program name. Text with
control characters (a newline, for example) is refused on both sides.
Window titles come back as JSON and are never sent back to the device.

**Typing that is cut off.** While the device types, the listener keeps the
request's input open. If that input ends early (the listener gave up, or
the link dropped), the entry script stops `wtype` at once. The start of the
text may then already be typed. The listener reports the utterance as
interrupted.

## Requirements

On the device:

- Hyprland, `grim` and `wtype`. Companion's [patched wtype](../wtype/README.md) avoids a
  known punctuation fault; see below for how to use it.
- `bash` 5.1 or later, coreutils (`head`, `timeout`).
- An OpenSSH server. It may listen on loopback only
  (`ListenAddress 127.0.0.1` and `ListenAddress ::1` in `/etc/ssh/sshd_config`).
- A systemd user session started with the graphical session
  (`graphical-session.target`), as on Omarchy.

On the server: Companion started with `--headless` (see
[running without a desktop](../../src/desktop/README.md#running-without-a-desktop)),
an OpenSSH server, and the `ssh` client.

## Installation

Replace the example names: `server.example` is the server, `you` is your user
on either side, `22022` is a free port on the server's loopback.

**1. On the server: a key for the listener.** No passphrase: the listener
never asks for one (`BatchMode`).

```sh
ssh-keygen -t ed25519 -N '' -C companion-listener -f ~/.ssh/companion-listener
```

**2. On the device: the entry script, and the listener's key, forced to it.**

```sh
install -Dm755 integrations/linked-desktop/companion-link-entry ~/.local/bin/companion-link-entry
```

Add one line to `~/.ssh/authorized_keys` on the device, with the public key
from step 1 (`~/.ssh/companion-listener.pub` on the server) at the end:

```text
restrict,from="127.0.0.1,::1",command="/home/you/.local/bin/companion-link-entry" ssh-ed25519 AAAA… companion-listener
```

`restrict` allows no terminal and no forwarding; `from=` accepts the key
only from the device's own loopback, which is where the forward arrives;
`command=` runs the entry script whatever the server asks for. To use the
patched `wtype`, put its directory first in the script's `PATH`:
`command="PATH=/home/you/wtype:/usr/local/bin:/usr/bin exec /home/you/.local/bin/companion-link-entry"`.

**3. On the device: a key for the outgoing connection, and a Host entry.**

```sh
ssh-keygen -t ed25519 -N '' -C companion-device -f ~/.ssh/companion-device
```

In `~/.ssh/config` on the device:

```text
Host companion-server
  HostName server.example
  User you
  IdentityFile ~/.ssh/companion-device
  IdentitiesOnly yes
```

Connect once by hand (`ssh companion-server true`) to check and accept the
server's host key.

**4. On the server: let the device's key hold the forward, and nothing else.**
Add one line to `~/.ssh/authorized_keys` on the server, with the public key
from step 3:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:22022",command="/usr/bin/false" ssh-ed25519 AAAA… companion-device
```

So that a link that died without a goodbye (sleep, a network change) frees
its port quickly, the server's SSH server should check its clients, for
example `ClientAliveInterval 15` and `ClientAliveCountMax 3` in
`/etc/ssh/sshd_config`. Until the old connection is gone, the device's new
one cannot bind the port and retries every 10 seconds.

**5. On the device: the service.** Replace `companion-server` and `22022`
in `companion-link.service` if you chose other names, then:

```sh
install -Dm644 integrations/linked-desktop/companion-link.service ~/.config/systemd/user/companion-link.service
systemctl --user daemon-reload
systemctl --user enable --now companion-link.service
systemctl --user status companion-link.service
```

**6. On the server: a Host entry for the device, and its host key.** In
`~/.ssh/config` on the server:

```text
Host companion-device
  HostName 127.0.0.1
  Port 22022
  User you
  IdentityFile ~/.ssh/companion-listener
  IdentitiesOnly yes
  HostKeyAlias companion-device
```

The listener requires the device's host key to be known already. Read it on
the device (`cat /etc/ssh/ssh_host_ed25519_key.pub`) and add it on the server
under the alias:

```sh
echo 'companion-device ssh-ed25519 AAAA…' >> ~/.ssh/known_hosts
```

Check the link from the server. It should print the window in front on the device as JSON:

```sh
ssh companion-device activewindow
```

**7. Start the listener.**

```sh
npm start -- --headless --linked-desktop companion-device
```

Its log shows `Linked desktop companion-device: connected`, or
`… the linked device is not connected (reason)` while the service is
stopped.

## Switching it off

- **For now:** `systemctl --user stop companion-link.service` on the device.
  The forward closes and the server can no longer reach the device. Start it
  again with `systemctl --user start companion-link.service`.
- **From the next login on:** `systemctl --user disable companion-link.service`.
- **For good:** remove the `companion-listener` line from the device's
  `~/.ssh/authorized_keys`. The key then opens nothing, even with the
  service running.

## Removal

On the device:

```sh
systemctl --user disable --now companion-link.service
rm ~/.config/systemd/user/companion-link.service ~/.local/bin/companion-link-entry
systemctl --user daemon-reload
```

Remove the `companion-listener` line from `~/.ssh/authorized_keys`, the
`companion-server` Host entry and, if you like, `~/.ssh/companion-device*`.

On the server, remove the `companion-device` line from
`~/.ssh/authorized_keys`, the `companion-device` Host entry and known_hosts
line, `~/.ssh/companion-listener*`, and start the listener without
`--linked-desktop`.

## Troubleshooting

- `ssh companion-device activewindow` answers
  `companion-link: no graphical session: …`: the entry script did not find
  the session's variables. It reads them from `systemctl --user
show-environment` (Hyprland sessions started by uwsm, as on Omarchy, put
  them there; otherwise add
  `exec-once = dbus-update-activation-environment --systemd WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE`
  to the Hyprland configuration), and otherwise from the session's sockets
  when there is exactly one.
- `companion-link: refused: …`: the request or a value did not match. The
  listener only sends what the table above allows; a refusal points to a
  version mismatch between the listener and the entry script.
- `Host key verification failed`: the device's host key is not in the
  server's known_hosts under `companion-device` (step 6).
- The service restarts every 10 seconds with `remote port forwarding
failed`: the server's port is still held by an earlier connection, or
  another program uses it (step 4).
