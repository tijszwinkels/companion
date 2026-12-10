# Linked desktop (experimental)

A Companion listener that runs on a server without a desktop
(`--headless`) can use another computer's desktop: the screenshot of the
window in front, taken when you stop speaking; typing dictated text
("insert …", "enter …") into the application in front; and, when you switch
them on, [desktop tools for its agents](#desktop-tools-for-agents) that look
at and operate the applications there, for example a browser you have open.
That other computer is the **device**, for example your laptop. Everything
else works as without a desktop: you listen through a paired browser
("Listen here"), and conversations, widgets and agents run on the server.

**You decide on the device, and only there, what each server may do**:
[the switches](#the-switches). Nothing is switched on at the start: the
screen (looking) and input (acting, for a limited time) are off until you
run `companion-link allow …` on the device. Several Companion servers can be
linked to one device, each with its own name and its own switches.

**Experimental.** The device's side as it was before the switches (the
entry script's screenshot and typing requests and the single service file)
has been tried on a real Hyprland 0.56 desktop through `ssh localhost`. The
switches, the `companion-link` command, the requests for agents (`clients`,
`focus`, `click`, `key`), the service template and the listener's own link
code have run against a stand-in device only. It does **not** check that the browser you speak into and the linked
device are the same computer: there is one link, and speech from any paired
browser takes its screenshot from, and types on, the linked device. Binding
a browser to its device is a later step. It also cannot tell for certain
where your keyboard is: see [the known limit](#known-limit-keyboard-focus).

The rule (what you see in each case, connected and not connected) is in the
[desktop protocol](../../src/desktop/README.md#linked-desktop).

## How it connects

```text
device                                          server
──────                                          ──────
companion-link@NAME ──── ssh -R ─────────────▶ sshd
  (outgoing; holds the forward)                   127.0.0.1:22022 ─┐
                                                                   │ forward
sshd 127.0.0.1:22 ◀───────────────────────────────────────────────┘
  └─ forced command: companion-link-entry ◀── listener: ssh companion-device WORD
       ├─ the switches of NAME: $XDG_RUNTIME_DIR/companion-link/permissions/NAME
       │    (set only by you, with the companion-link command)
       └─ hyprctl, grim, wtype, companion-link-pointer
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
- The entry script knows which server asks by the key it logged in with,
  and applies that server's switches (below).
- Several servers: one service instance, one key line and one name per
  server (`companion-link@office.service`, `companion-link:office`, …).
- **`companion-link deny all` switches a link off at once; stopping its
  service cuts the link. Removing the key line switches it off for good.**

## What the server can do through the link

The link gives the server exactly these requests, and nothing else. Each
needs one of the two [switches](#the-switches):

| Request        | Switch | Runs on the device                                                                                                                                                                        |
| -------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `activewindow` | screen | `hyprctl -j activewindow`                                                                                                                                                                 |
| `monitors`     | screen | `hyprctl -j monitors`                                                                                                                                                                     |
| `clients`      | screen | `hyprctl -j clients` (the list of windows)                                                                                                                                                |
| `screenshot`   | screen | `grim -t png -s SCALE -g "X,Y WxH" -` (one rectangle, at most 1280 pixels a side after scaling)                                                                                           |
| `type`         | input  | `wtype -d 1 -- TEXT`, if the window named is in front                                                                                                                                     |
| `key-return`   | input  | `wtype -k Return`, if the window named is in front                                                                                                                                        |
| `key`          | input  | one key or combination from a fixed list, `wtype -M ctrl -k l -m ctrl`, if the window named is in front                                                                                   |
| `click`        | input  | if the window named is in front at exactly the rectangle of the agent's screenshot: moves the pointer to a point inside it, checks it got there, clicks (`companion-link-pointer --left`) |
| `focus`        | input  | brings the window named to the front (`hyprctl dispatch 'hl.dsp.focus({ window = "address:0x…" })'`), not while the screen is locked or a layer holds the keyboard exclusively            |
| `hold`         | —      | nothing; keeps the shared connection open                                                                                                                                                 |

That is still a lot. Whoever controls the listener's account on the server
can, while the service runs and the switches allow it: read the titles and
applications of your windows, take a screenshot of any rectangle of your
screen, bring any window to the front, click into it, type text into it and
press keys, Enter included. If a terminal has focus, typed text plus Enter
runs a command as you. Link a device only to a server whose account you
trust as much as someone sitting at your keyboard, switch input on only for
as long as you need it, and stop the service when you do not need the link.

**The rule for text.** SSH joins a command's words into one string that a
shell on the device parses. So the command the listener sends is always
exactly one word from the table above. Every value travels on standard
input instead: the screenshot rectangle as one line of numbers; for every
request that acts, first the address of the window it is for, then for
typing the text as its length in bytes on one line followed by exactly
those bytes, for a key its name (`ctrl+l`), for a click the point as two
integers (`640 380`).
The listener checks each value before sending, and the entry script checks
it again against a fixed pattern before passing it to the program as one
argument. Nothing is evaluated, split or used as a program name. Text with
control characters (a newline, for example) is refused on both sides.
Window titles come back as JSON and are never sent back to the device.
Hyprland 0.56 takes a focus change and a pointer move only as Lua code;
the entry script writes that code itself from numbers it holds (the
address checked as at most 15 hex digits and printed again with
`printf '0x%x'`, the point as two integers printed with `%d`), so no byte of
the request ever reaches Lua. A key name is looked up in the script's own
table; the request's text is never passed on.

**Into the window it was meant for.** Right before typing starts, and again
right before Return, the entry script checks that the window the listener
named is in front, as its last step before `wtype`; if you had switched to
another window, nothing is typed. These checks are snapshots: a switch in
the few milliseconds between the last check and the first keystroke is not
seen. Once typing has started, it goes on into whatever has focus: switching
windows halfway through a long dictation sends the rest there, as on a local
desktop.

**Typing that is cut off.** While the device types (or presses Return), the
listener keeps the request's input open. If that input ends early (the
listener gave up, or the link dropped), the entry script stops `wtype` at
once. The start of the text may then already be typed. Stopping the typing program does not recall keystrokes that were already sent: on a busy desktop a few characters can still arrive a moment after the request has ended. The listener reports
the utterance as interrupted. If the link drops right after the listener
asked for Return, Return may already have been pressed even though its
answer was lost; the listener's log says so. Every program also has its own time limit on
the device.

## The switches

You decide on the device what each linked server may do. The server cannot
change it, and learns it only when it asks: a request that is not allowed is
refused by the entry script, with the switch named.

Two switches per link:

- **screen**, on or off: every request that looks (the window in front, the
  monitors, the list of windows, screenshots).
- **input**, off or on until a clock time: every request that acts (typing,
  Return, keys, clicks, bringing a window to the front). On for 15 minutes,
  1 hour, 8 hours or until you log out. There is no "always".

Nothing is on at the start. The switches live in the session's runtime
directory, `$XDG_RUNTIME_DIR/companion-link/permissions/NAME`, which is
emptied when you log out and when the computer restarts: then everything is
off again. They also name the graphical login (the Hyprland instance) they
were set in, so they are off in a later login even when the runtime
directory outlived the earlier one (another login of yours kept it, or
lingering), and the server's key they were set for, so a new key put under
the same name starts switched off. `deny` without a name also switches off
what is stored for a server whose key line you removed. A missing file means off. A file that cannot be read or
understood means the request is refused ("cannot tell").

The `companion-link` command (installed beside the entry script) is the only
way to change them:

```sh
companion-link allow screen              # the server may look
companion-link allow input 15m           # … and act, for 15 minutes (or 1h, 8h, session)
companion-link deny input                # no more acting
companion-link deny all                  # nothing
companion-link status                    # one line per link
```

`status` prints one line per link, for you or a status bar:

```text
office: screen, input until 14:30
laptop-backup: off
```

(`off`, `screen`, `input until HH:MM`, `input until logout`, or
`cannot tell (why)`.) A refusal names the command that switches the
refused switch on for that link, for example `the screen is switched off on
this computer (to allow it there: companion-link office allow screen)`, so
an agent can tell you exactly what to run. With several links, name the link first:
`companion-link office allow screen`. Without a name, `deny` switches every
link off and `status` lists every link; `allow` then needs a name. With one
link the name may be left out. `allow` and `status` must run inside your
desktop session (a terminal on the desktop); `deny` works from anywhere,
switches off only what it names, and keeps going when one link's file
cannot be written (it reports that link at the end).
Link names `allow`, `deny`, `status` and `help` are not valid; a key line
with an invalid name is reported and left out, and the other links still
work. Each change replaces the link's file in one step, under a lock, so
the entry script always reads the old or the new switches, never half of
each.

**How the device knows which server asks.** By the key it logged in with.
Each server's key line in `~/.ssh/companion-link_authorized_keys` ends with
the comment `companion-link:NAME` (lower-case letters, digits and `-`, at
most 32). The SSH server tells the entry script which key was used
(`ExposeAuthInfo yes` in the `Match` block of step 2, the file named by
`$SSH_USER_AUTH`), and the switches of that NAME apply. Without that
setting, or with a key that has no such comment, or two, every request but
`hold` is refused: "cannot tell".

**Checked at every request.** The entry script compares the stored end time
with the clock at each request, and once more right before the program that
acts starts (after its window checks). Nothing runs in the background, and
nothing has to switch input off when the time is up. A request that is
already running when you switch off (typing a long text, for example) is
not stopped: the switch decides when a request starts.

**What the listener shows.** A screenshot that is switched off is left out,
with the reason in the listener's log. "insert …" and "enter …" need both
switches: without the screen there is no screenshot to say which window the
text is for, and Activity shows "Not typed: the screen is switched off on
the linked device"; with the screen but not input, "Not typed: input is
switched off on the linked device". Both are Skipped. Agents get the
device's refusal (below).

## Desktop tools for agents

A Claude Code conversation of a listener started with `--linked-desktop` can
get six tools that act on the device:

| Tool                       | What it does on the device                                                                   | Switch        |
| -------------------------- | -------------------------------------------------------------------------------------------- | ------------- |
| `list_windows`             | the windows on every workspace: address, application, title, place                           | screen        |
| `screenshot_active_window` | a picture of the window in front, at most 1280 pixels a side (`image_scale` says how scaled) | screen        |
| `focus_window`             | brings a window from the list to the front                                                   | screen, input |
| `click_active_window`      | one left click at a point of the window in front, from a fresh screenshot                    | screen, input |
| `type_text_active_window`  | types text (at most 4000 characters) into the window in front, if it is the one named        | input         |
| `press_keys_active_window` | one key or combination (`Return`, `ctrl+l`, `Page_Down`, …), if that window is in front      | input         |

The first four are the desktop tools Companion gives Claude Code on a local
desktop, with the same names, arguments and checks; the last two are what
operating a browser needs. Scrolling is done with `Page_Down`, `Page_Up`,
the arrows or `space`.

**Switching them on.** In the agent directory's `claude-tools.json` (see
[the parity tools](../../src/agents/claude/parity/README.md)):

```json
{ "desktop": { "linkedDevice": true } }
```

With it, a listener that has a linked desktop offers these six tools to
every new Claude Code turn; a listener without one offers no desktop tools
at all. Without `linkedDevice`, the desktop group is the local one, as
before. The switches on the device still decide every call.

**How a call reaches the device.** The tools run in Claude Code's MCP
bridge, a separate process. It sends each call to the listener, over the
same loopback endpoint and per-turn token as the session tools. The listener
checks the call, turns it into one of the requests above, and sends it
through its one link. The bridge opens no connection of its own. The
listener accepts these calls only from a Claude Code turn for which it read
`linkedDevice` in `claude-tools.json` itself; any other turn's token (a Pi
turn, a turn without the setting) is refused. At most four calls run at
once (more are refused as busy, nothing done), and an acting call that
arrives twice with the same tool-use ID is carried out once.

**What an agent is told.** Every tool's description says that the screen is
the user's own computer, that a refusal "switched off on this computer"
means the user has to switch it on there with `companion-link allow …`, and
that it must not retry in a loop. When the link is down the agent gets "the
linked device is not connected"; when the link was lost during an action, it
is told that the action may or may not have happened.

**Checks before acting** are the ones of dictation and more: for typing,
keys, clicks and bringing a window to the front, the screen must not be
locked and no layer surface may hold the keyboard exclusively; for typing,
keys and clicks the window named must be in front. A click goes only to a
window that is still exactly where the agent's screenshot showed it
(position and size), before the pointer moves and again before the click,
and only once the pointer is exactly on the point. The [keyboard-focus limit](#known-limit-keyboard-focus)
applies to every acting tool.

**Not for Pi conversations.** Pi conversations get their desktop tools from
the user's own Pi extension, which acts locally. Through the link they
would need a Pi extension that calls the same listener endpoint.

## Installing the pointer helper

A click needs a small program that clicks through the Wayland
virtual-pointer protocol: the same `pointer-click` helper the local desktop
tools name in `claude-tools.json` (`desktop.pointerHelper`), with its two
calls `--check` (can it click here?) and `--left` (one left click where the
pointer is). The entry script runs it only from a fixed place: a file named
`companion-link-pointer` beside the entry script. Copy it there:

```sh
install -m755 /path/to/pointer-click ~/.local/bin/companion-link-pointer
```

It must belong to you and only you may change it, like the entry script.
Without it, clicks are refused ("no pointer helper on this computer"); all
other requests work.

## Requirements

On the device:

- Hyprland with the Lua configuration (tried with 0.56), `grim` and
  `wtype`. To use Companion's [patched wtype](../wtype/README.md), see
  [using another wtype](#using-another-wtype).
- A UTF-8 locale (`locale -a` lists `C.utf8`, `C.UTF-8` or another
  `….utf8`): wtype needs one for any text beyond ASCII. Without one, only
  ASCII text is typed and other text is refused with that reason.
- `bash` 5.1 or later, coreutils 8.30 or later (`env -S` starts both
  device scripts without inherited shell options; `head`, `timeout`, `sleep`,
  `mktemp`, `mv`), `setsid` and `flock` (util-linux), `awk`, `iconv` and
  `locale`.
- For clicks: the [pointer helper](#installing-the-pointer-helper).
- An OpenSSH server. It may listen on loopback only
  (`ListenAddress 127.0.0.1` and `ListenAddress ::1` in `/etc/ssh/sshd_config`).
- A systemd user session started with the graphical session
  (`graphical-session.target`), as on Omarchy.

On the server: Companion started with `--headless` (see
[running without a desktop](../../src/desktop/README.md#running-without-a-desktop)),
an OpenSSH server, and the `ssh` client.

## Known limit: keyboard focus

Before typing and before Return, the device checks that the window the text
is for is Hyprland's _active window_. That is not the same as having the
keyboard. When you click into a layer-shell surface that takes the keyboard
on demand (Companion's own sidebar, many launchers, some notifications),
the keyboard goes there and the active window stays the same. Hyprland 0.56
does not report which surface has the keyboard: no `hyprctl` request, no
field of the Lua objects (`hl.get_active_window`, `hl.get_layers`, …), no
Lua event and no IPC event carries it (checked in Hyprland's source).

So the device refuses only where it can know:

- **the screen is locked** (`hyprctl -j locked`): "not typed: the screen is
  locked";
- **a layer surface with exclusive keyboard interactivity is mapped** (read
  from `hl.get_layers()` through `hyprctl repl`): Hyprland gives such a
  surface the keyboard and does not let focus move away. "not typed: the
  keyboard is in a layer surface (its name)". This needs Hyprland's Lua
  configuration; without it the device refuses to type, with that reason.

**Not caught:** a layer surface with _on-demand_ keyboard interactivity that
you clicked into, or that took the keyboard when it opened. Then the text,
and Return for "enter …", go into that surface. Before speaking "insert …"
or "enter …", click into the window you mean. Companion's listener typing on
a local desktop uses the same active-window check and has the same limit.

All three checks (lock, exclusive layer, active window) are snapshots taken
right before the keystroke, the active window last: a change in the
milliseconds after them is not seen. The same holds for the agents' tools:
typing, keys and clicks.

## Other known limits

- **While input is on, the server can do whatever you can do at the
  keyboard.** That includes typing a command into a terminal, and so
  running `companion-link allow input 8h` itself to extend its own time.
  The switches protect you while they are off; switch input on only for as
  long as a task needs, and only for a server whose account you trust.
- **Agents and dictation are not kept apart.** An agent's key or click can
  land between dictated words typed into the same window (and the other way
  round), as with the local desktop tools and local dictation on one
  desktop. Do not dictate into the window an agent is working in.
- **An `XDG_RUNTIME_DIR` that is set but empty is treated as unset**: both
  device programs then use `/run/user/UID`, the usual place of the
  switches (which still have to name this server's key and this login).
- **"Not typed: the screen is switched off …"** is also shown when the
  device could not tell the switch (a damaged switch file); the listener's
  log has the device's exact reason.

- **A switch decides when a request starts.** Switching input off does not
  stop a request that is already running (a long text being typed); the
  next request is refused.
- **Screenshots for agents are at most 1280 pixels a side.** A larger
  window comes back scaled down; small text may then be hard to read. A
  very detailed window (a photo) whose image is still too large is taken
  once more at 60 % of that.
- **Each tool call is one or more requests over SSH**, each about 60–90 ms
  more than locally on loopback, plus the network's round trip. A
  screenshot is three requests.
- **One link per server.** Several servers can be linked to one device; one
  server links to one device.

## Using another wtype

Over SSH the entry script runs with the SSH server's own `PATH`, not your
login shell's, so it finds `/usr/bin/wtype` even when your own
`~/.local/bin/wtype` comes first in a terminal. To use another wtype (for
example Companion's [patched wtype](../wtype/README.md)), put its directory
first in the `PATH` of the `ForceCommand` line of step 2:

```text
    ForceCommand PATH=/home/you/wtype:/usr/local/bin:/usr/bin exec /home/you/.local/bin/companion-link-entry
```

The checklist below shows which wtype the entry script will use.

## Supported configuration

The link relies on a handful of SSH settings on both machines. Your
machines keep their own SSH servers and clients; these settings are
requirements. A set-up outside this list is not supported. The checklist
at the end of this section helps to catch common mistakes; it proves
nothing.

**The device's SSH server**, for connections that arrive on its loopback
(through the forward); the `Match Address 127.0.0.1,::1` block of step 2:

- only your account (`AllowUsers`), only public keys, no passwords;
- keys only from `~/.ssh/companion-link_authorized_keys`: no
  `AuthorizedKeysCommand`, no principals file, no certificate authority;
- every connection runs the entry script (`ForceCommand`);
- the key used is told to the entry script (`ExposeAuthInfo yes`), so that
  it can apply that server's switches;
- no forwarding, no terminal, no `~/.ssh/rc`, no client environment
  variables (`AcceptEnv` names one that nobody sends).

**The device's desktop**: Hyprland with the Lua configuration, and a UTF-8
locale (see Requirements).

**The device's files**: the entry script, `companion-link` and
`companion-link-pointer` belong to you (or root) and only their owner can
change them; the key file is readable by you alone, and each line carries
`restrict`, `from="127.0.0.1,::1"` and `command=` with the entry script, and
ends with the comment `companion-link:NAME`, one name per server.

**The device's ssh client**, the `companion-server-NAME` Host entry each
link's service uses: no agent or X11 forwarding and no forwards of its own
(the service sets its one reverse forward itself).

**The server's SSH server**, for the tunnel account (the `Match User
companion-tunnel` block of step 4): only the reverse forward
(`AllowTcpForwarding remote`, `PermitListen 127.0.0.1:22022`, `PermitOpen
none`, no Unix-socket forwarding, `GatewayPorts no`, `PermitTunnel no`), no
X11 or agent forwarding, no terminal, `ForceCommand /usr/bin/false`, no
`DisableForwarding` (it would stop the forward too), and a keep-alive that
drops a dead connection within about a minute: `ClientAliveInterval 15`
and `ClientAliveCountMax 3` (a count of 0 never drops it, and the old
connection then keeps the port). Its key file holds the device's key with
`restrict,port-forwarding,permitlisten="127.0.0.1:22022"` (without
`port-forwarding`, `restrict` refuses the forward).

**The server's ssh client**, the `companion-device` Host entry the
listener uses: `HostName 127.0.0.1` and the forwarded port, no
`ProxyCommand`, `ProxyJump` or `KnownHostsCommand`, known-hosts files given
as plain absolute paths (no spaces, no `%`) that hold the device's host key,
and a key that opens without a passphrase.

### Checklist

A few commands to compare a set-up with the list above. They catch common
mistakes; they prove nothing. Replace `you`, the port and the paths with
yours. Newer OpenSSH versions (10 and later) print the setting names of
`sshd -T` with capitals (`AllowUsers you`), older ones in lower case
(`allowusers you`); the commands match both (`grep -i`), and the expected
lines below are written in lower case. (`ssh -G` prints lower case in both.)

**On the device**, the SSH server for a connection through the forward
(administrator rights):

```sh
sudo sshd -T -C user=you,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=22 | grep -i -E '^(allowusers|authenticationmethods|passwordauthentication|kbdinteractiveauthentication|authorizedkeysfile|authorizedkeyscommand|authorizedprincipalsfile|trustedusercakeys|acceptenv|forcecommand|exposeauthinfo|disableforwarding|permittty|permituserrc) '
```

Expect exactly these lines, one each: `allowusers you`,
`authenticationmethods publickey`, `passwordauthentication no`,
`kbdinteractiveauthentication no`,
`authorizedkeysfile .ssh/companion-link_authorized_keys`,
`authorizedkeyscommand none`, `authorizedprincipalsfile none`,
`trustedusercakeys none`, `acceptenv COMPANION_LINK_ACCEPTS_NO_VARIABLES`,
`forcecommand /home/you/.local/bin/companion-link-entry` (or the `PATH=… exec
…` form), `exposeauthinfo yes`, `disableforwarding yes`, `permittty no`,
`permituserrc no`. Run it again with `user=root` and with
`addr=::1,laddr=::1`: the same lines.

```sh
cat ~/.ssh/companion-link_authorized_keys
ls -l ~/.local/bin/companion-link-entry ~/.local/bin/companion-link ~/.local/bin/companion-link-pointer ~/.ssh/companion-link_authorized_keys
~/.local/bin/companion-link status
env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin sh -c 'for p in wtype hyprctl grim; do command -v "$p" || echo "$p: missing"; done'
locale -a | grep -i utf
hyprctl repl 'return 1'
ssh -G -o ClearAllForwardings=no companion-server-office | grep -i -E '^(hostname|user|forwardagent|forwardx11|localforward|remoteforward|dynamicforward) '
```

Expect: every key line starts with
`restrict,from="127.0.0.1,::1",command="/home/you/.local/bin/companion-link-entry" ssh-`
and ends with ` companion-link:NAME`, a different NAME per server;
the three programs `-rwxr-xr-x` and the key file `-rw-------`, all yours;
one status line per link (`office: off` right after a login); three paths and no `…: missing` line, the wtype path being the one the entry
script will use (with a `PATH=`
in `ForceCommand`, put that PATH in the `env -i` line instead); at least one
`….utf8` locale; `1` (run it in your desktop session, not over SSH);
`hostname server.example`, `user companion-tunnel`, `forwardagent no`,
`forwardx11 no` and no `…forward` lines.

**On the server**, the SSH server for the tunnel account (administrator
rights), and its key file:

```sh
sudo sshd -T -C user=companion-tunnel,host=device,addr=192.0.2.1,laddr=127.0.0.1,lport=22 | grep -i -E '^(allowtcpforwarding|disableforwarding|permitlisten|permitopen|allowstreamlocalforwarding|gatewayports|permittunnel|x11forwarding|allowagentforwarding|permittty|forcecommand|clientaliveinterval|clientalivecountmax) '
sudo cat ~companion-tunnel/.ssh/authorized_keys
```

Expect: `allowtcpforwarding remote`, `disableforwarding no`,
`permitlisten 127.0.0.1:22022`, `permitopen none`,
`allowstreamlocalforwarding no`, `gatewayports no`, `permittunnel no`,
`x11forwarding no`, `allowagentforwarding no`, `permittty no`,
`forcecommand /usr/bin/false`, `clientaliveinterval 15`,
`clientalivecountmax 3`; and the key line starting with
`restrict,port-forwarding,permitlisten="127.0.0.1:22022" ssh-`.

**On the server**, as the listener's user, its Host entry and the device's
host key:

```sh
ssh -G companion-device | grep -i -E '^(hostname|port|proxycommand|proxyjump|knownhostscommand|hostkeyalias|userknownhostsfile) '
ssh-keygen -lF companion-device -f "$(ssh -G companion-device | awk '$1 == "userknownhostsfile" { print $2 }')"
```

Expect: `hostname 127.0.0.1`, `port 22022`, `hostkeyalias companion-device`,
known-hosts paths without spaces or `%`, and no proxy or known-hosts command
(none, or `none`); a fingerprint equal to the one the device shows for
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`.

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
install -Dm755 integrations/linked-desktop/companion-link ~/.local/bin/companion-link
```

For clicks, also the [pointer helper](#installing-the-pointer-helper).

The forward makes the device's SSH server reachable from the server, so
connections that arrive on the device's loopback must not get anything but
the Companion key: no password, no other key, no forwarding. At the end of
`/etc/ssh/sshd_config` on the device (as root), then reload its SSH server
(`systemctl reload sshd`):

```text
Match Address 127.0.0.1,::1
    AllowUsers you
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AuthorizedKeysFile .ssh/companion-link_authorized_keys
    AuthorizedKeysCommand none
    AuthorizedPrincipalsFile none
    TrustedUserCAKeys none
    AcceptEnv COMPANION_LINK_ACCEPTS_NO_VARIABLES
    ForceCommand /home/you/.local/bin/companion-link-entry
    ExposeAuthInfo yes
    DisableForwarding yes
    PermitTTY no
    PermitUserRC no
```

Connections from the device's own loopback then reach only your account
(`AllowUsers`; put your user name there), and only with a key from
`~/.ssh/companion-link_authorized_keys`: no other key source (no
`AuthorizedKeysCommand`, no certificate authority) and no environment
variables from the client (`AcceptEnv` names one that nobody sends), and
whatever key is used, only the entry script runs (`ForceCommand`, which also
wins over a `ForceCommand` set for the whole device, such as
`internal-sftp`). This
also applies to an `ssh localhost` of your own. Check what the SSH server
will really use for such a connection; the output must show exactly these
values, whatever the rest of your configuration says (newer OpenSSH versions
print the names with capitals, `AllowUsers you`; `grep -i` finds both):

```sh
sudo sshd -T -C addr=127.0.0.1,user=you,host=localhost,laddr=127.0.0.1,lport=22 \
  | grep -i -E '^(allowusers|authenticationmethods|authorizedkeysfile|authorizedkeyscommand|authorizedprincipalsfile|trustedusercakeys|acceptenv|forcecommand|exposeauthinfo|disableforwarding|permittty|passwordauthentication|kbdinteractiveauthentication) '
```

Expect `allowusers you`, `authenticationmethods publickey`,
`authorizedkeysfile .ssh/companion-link_authorized_keys`,
`authorizedkeyscommand none`, `authorizedprincipalsfile none`,
`trustedusercakeys none`, `acceptenv COMPANION_LINK_ACCEPTS_NO_VARIABLES`,
`forcecommand /home/you/.local/bin/companion-link-entry`,
`exposeauthinfo yes`, `disableforwarding yes`, `permittty no`, and `no` for
both password settings. `ExposeAuthInfo` tells the entry script which key
(which server) is asking, so that the right [switches](#the-switches)
apply.

Choose a short name for this server's link, for example `office` (lower-case
letters, digits and `-`). Put one line in
`~/.ssh/companion-link_authorized_keys`, with the public key from step 1
(`~/.ssh/companion-listener.pub` on the server, without its own comment) and
then `companion-link:` and the name at the end:

```text
restrict,from="127.0.0.1,::1",command="/home/you/.local/bin/companion-link-entry" ssh-ed25519 AAAA… companion-link:office
```

Another server gets its own line, with its own key and name.

```sh
chmod 600 ~/.ssh/companion-link_authorized_keys
```

`restrict` allows no terminal and no forwarding; `from=` accepts the key
only from the device's own loopback, which is where the forward arrives;
`command=` runs the entry script whatever the server asks for (the
`ForceCommand` of the `Match` block does the same once more); the comment
names the link whose [switches](#the-switches) apply to this key. To use the
patched `wtype`, see [using another wtype](#using-another-wtype).

**3. On the device: a key for the outgoing connection, and a Host entry.**

```sh
ssh-keygen -t ed25519 -N '' -C companion-device -f ~/.ssh/companion-device
```

In `~/.ssh/config` on the device, a Host entry named after the link:

```text
Host companion-server-office
  HostName server.example
  User companion-tunnel
  IdentityFile ~/.ssh/companion-device
  IdentitiesOnly yes
```

Connect once by hand (`ssh companion-server-office true`) to check and
accept the server's host key.

**4. On the server: an account that can hold the forward, and nothing else.**
The device's key gets its own account on the server, so that it cannot
reach anything the server's own users can (with a key in your own account,
`port-forwarding` would also let it open connections to the server's local
services and sockets, the listener's control socket among them). As root:

```sh
useradd --system --create-home --shell /usr/sbin/nologin companion-tunnel
install -d -m 700 -o companion-tunnel -g companion-tunnel ~companion-tunnel/.ssh
```

Add one line to `~companion-tunnel/.ssh/authorized_keys` (owned by
`companion-tunnel`, mode 600) with the public key from step 3:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:22022" ssh-ed25519 AAAA… companion-device
```

And at the end of `/etc/ssh/sshd_config`, then reload the SSH server
(`systemctl reload sshd`, or `ssh` on Debian and Ubuntu):

```text
Match User companion-tunnel
    AllowTcpForwarding remote
    PermitListen 127.0.0.1:22022
    PermitOpen none
    AllowStreamLocalForwarding no
    GatewayPorts no
    X11Forwarding no
    AllowAgentForwarding no
    PermitTTY no
    PermitTunnel no
    ForceCommand /usr/bin/false
    ClientAliveInterval 15
    ClientAliveCountMax 3
```

`AllowTcpForwarding remote` allows only the reverse forward, `PermitListen`
only on that loopback port, `GatewayPorts no` keeps it on loopback even if
the server's global setting says otherwise, and no session, terminal, agent
or socket forwarding is possible. `ClientAlive` frees the port within about
a minute when a link died without a goodbye (sleep, a network change);
until then the device's new connection cannot bind it and retries every 10
seconds. After step 5, check on the server that the port listens on
loopback only: `ss -ltn 'sport = :22022'` shows `127.0.0.1:22022`, never
`0.0.0.0` or `*`.

**5. On the device: the service, one instance per link.** Upgrading from
the single `companion-link.service` of an earlier version? Stop and remove
it first, or it keeps holding the server's port:
`systemctl --user disable --now companion-link.service` and
`rm ~/.config/systemd/user/companion-link.service`. Its key line needs the
`companion-link:NAME` comment and the `Match` block `ExposeAuthInfo yes`
(step 2); until then every request is refused ("cannot tell"). Update the
device's entry script too: a listener of this version does not use an
older one, which enforces no switches (its log says "the device's entry
script is older …", and the link stays not connected). The new service is a template,
`companion-link@NAME.service`, that connects to the Host entry
`companion-server-NAME`. If the server's port is not `22022`, change it in
the file (for different ports per link, install a copy per link). Then:

```sh
install -Dm644 'integrations/linked-desktop/companion-link@.service' ~/.config/systemd/user/companion-link@.service
systemctl --user daemon-reload
systemctl --user enable --now companion-link@office.service
systemctl --user status companion-link@office.service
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

Check the link from the server. Nothing is switched on yet, so it is
refused with `companion-link: the screen is switched off on this computer`;
after `companion-link allow screen` on the device it prints the window in
front as JSON:

```sh
ssh companion-device activewindow
```

**7. Go through the checklist** (end of "Supported configuration" above)
on both machines.

**8. Start the listener.**

```sh
npm start -- --headless --linked-desktop companion-device
```

Its log shows `Linked desktop companion-device: connected`, or
`… the linked device is not connected (reason)` while the service is
stopped.

**9. On the device: switch on what you want**, when you want it:
`companion-link allow screen` for the screenshot at the end of speech,
`companion-link allow input 1h` for typing (see [the switches](#the-switches)).
After each login everything is off again.

## Switching it off

- **What it may do:** `companion-link deny all` (or `deny input`) on the
  device. Applies from the next request on; the link stays up.
- **For now:** `systemctl --user stop companion-link@office.service` on the
  device. The forward closes and that server can no longer reach the device.
  Start it again with `systemctl --user start companion-link@office.service`.
- **From the next login on:** `systemctl --user disable companion-link@office.service`.
- **For good:** remove that server's line from the device's
  `~/.ssh/companion-link_authorized_keys`, **then end the connection that is open now**:
  `systemctl --user restart companion-link@office.service` (or stop it). SSH checks
  the key only when a connection starts, so the listener's open connection
  would keep working until it ends. After that the key opens nothing, even
  with the service running.

## Removal

On the device, first the key, then the connection, then the rest:

```sh
~/.local/bin/companion-link deny all                     # every stored switch off first
rm ~/.ssh/companion-link_authorized_keys
systemctl --user list-units --all --plain --no-legend 'companion-link@*'   # every link's instance
systemctl --user disable --now companion-link@office.service             # for each of them
systemctl --user list-units --all --plain --no-legend 'companion-link@*'   # must show none running
rm ~/.config/systemd/user/companion-link@.service ~/.local/bin/companion-link-entry \
  ~/.local/bin/companion-link ~/.local/bin/companion-link-pointer
rm -rf "${XDG_RUNTIME_DIR:?run this in your desktop session}/companion-link/permissions"   # the switches only
systemctl --user daemon-reload
```

(`systemctl disable` takes the instances' full names, not a pattern; only
when none is left running is the server cut off.)

Then remove the `Match Address 127.0.0.1,::1` block from the device's
`/etc/ssh/sshd_config` and reload its SSH server, and remove the
`companion-server-NAME` Host entries and, if you like, `~/.ssh/companion-device*`.

On the server, in this order (the `Match` block is what keeps the device's
key from opening anything else, so it goes last):

```sh
rm ~companion-tunnel/.ssh/authorized_keys      # the device's key opens nothing any more
pkill -KILL -u companion-tunnel                # end its connection, if one is open
userdel --remove companion-tunnel
```

Then remove the `Match User companion-tunnel` block from
`/etc/ssh/sshd_config` and reload the SSH server, the `companion-device`
Host entry and known_hosts line and `~/.ssh/companion-listener*`, and start
the listener without `--linked-desktop`.

## Troubleshooting

- `ssh companion-device activewindow` answers
  `companion-link: no graphical session: …`: the entry script did not find
  the session's variables. It reads them from `systemctl --user
show-environment` (Hyprland sessions started by uwsm, as on Omarchy, put
  them there; otherwise add
  `exec-once = dbus-update-activation-environment --systemd WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE`
  to the Hyprland configuration), and otherwise from the session's sockets
  when there is exactly one.
- `companion-link: the screen is switched off on this computer`, or
  `not typed: input is switched off on this computer`: the switch is off,
  or input's time ran out. Switch it on with `companion-link allow …`
  ([the switches](#the-switches)); `companion-link status` shows the state.
- `companion-link: cannot tell whether … (the SSH server does not say which
key was used …)`: `ExposeAuthInfo yes` is missing from the `Match` block
  (step 2). `(… no companion-link:NAME comment)`: the key's line does not end
  with the link's name. `(… not a readable file …)`: the switch file was
  changed by something other than `companion-link`; run
  `companion-link deny all` to write it again.
- `not clicked: no pointer helper on this computer`: see
  [installing the pointer helper](#installing-the-pointer-helper).
- `companion-link: refused: …`: the request or a value did not match. The
  listener only sends what the table above allows; a refusal points to a
  version mismatch between the listener and the entry script.
- `Host key verification failed`: the device's host key is not in the
  server's known_hosts under `companion-device` (step 6).
- The service restarts every 10 seconds with `remote port forwarding
failed`: the server's port is still held by an earlier connection, or
  another program uses it (step 4).
- The listener stops at start with `the Host entry leads to …`: the
  `companion-device` entry must say `HostName 127.0.0.1` (the forwarded port
  on the server itself) and use no `ProxyCommand` or `ProxyJump`.
- … `must not use a KnownHostsCommand` or `known-hosts files … cannot be told
apart`: the listener copies the entry's host-key settings into its own
  configuration (known-hosts files, a `RevokedHostKeys` file and the
  accepted host-key algorithms, nothing else) and refuses what it cannot
  copy exactly: a `KnownHostsCommand`, or a known-hosts path with a space or
  a `%` in it.
