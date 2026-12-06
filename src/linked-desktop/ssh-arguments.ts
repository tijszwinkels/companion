/**
 * The `ssh` command lines of the linked desktop.
 *
 * SECURITY BOUNDARY. These are the only places where the listener builds a
 * command for the link. Each one ends with `-- HOST WORD`: HOST is the
 * checked name from `--linked-desktop`, WORD a constant from requests.ts.
 * Nothing that came from speech, a window or a model is ever part of them;
 * values travel on standard input (see requests.ts).
 *
 * HOST names a `Host` entry of the server user's SSH configuration
 * (~/.ssh/config). That entry says where the device's forwarded port is
 * (HostName 127.0.0.1, Port), which user and key to use, and which host key
 * to expect (HostKeyAlias, known_hosts). The options below are added to it:
 * they keep the connection from ever asking a question, require the
 * device's host key to be known already, and switch off everything the
 * link does not use (forwardings, agent, X11, local commands), whatever the
 * configuration says.
 */

import { holdRequestWord, type LinkRequestWord } from './requests.ts';

/**
 * A `Host` alias: letters, digits, dot, dash and underscore, starting with
 * a letter or digit, so it can never be read as an option, a user@ prefix
 * or a port.
 */
const hostAliasPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Check `--linked-desktop HOST` before anything is started. */
export function checkHostAlias(host: string): string {
  if (!hostAliasPattern.test(host)) {
    throw Error(
      '--linked-desktop needs the name of a Host entry in ~/.ssh/config ' +
        '(letters, digits, ".", "-" and "_"), for example companion-device',
    );
  }
  return host;
}

/** Options common to the shared connection and every request through it. */
function commonOptions(controlPath: string): string[] {
  return [
    // No terminal; never a password, passphrase or host-key question.
    '-T',
    '-o',
    'BatchMode=yes',
    // The device's host key must already be in known_hosts. Without this a
    // process that took over the forwarded port while the link was down
    // could pose as the device and receive the dictated text.
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'ConnectTimeout=5',
    // Nothing besides the request itself, whatever ~/.ssh/config says.
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    'LogLevel=ERROR',
    // The shared connection's socket, in a private directory (link.ts).
    '-S',
    controlPath,
  ];
}

/** Where the checked Host entry leads (`checkResolvedConfiguration`). */
export interface LinkDestination {
  hostName: string;
  port: string;
}

/**
 * The shared connection ("master"): it runs the device's `hold` request,
 * which answers one ready line and then waits for the end of its input. The
 * listener holds that input open; when the listener ends, even by a crash,
 * the input ends, `hold` ends and this ssh process exits with it.
 * ServerAlive notices a link that went silent within about 15 seconds.
 */
export function masterArguments(
  host: string,
  controlPath: string,
  destination: LinkDestination,
): string[] {
  return [
    ...commonOptions(controlPath),
    // The destination checked at start, pinned: an edit of ~/.ssh/config
    // while the link is down cannot send a reconnect anywhere else.
    '-o',
    `HostName=${destination.hostName}`,
    '-o',
    `Port=${destination.port}`,
    '-o',
    'ProxyCommand=none',
    '-o',
    'ProxyJump=none',
    '-M',
    '-o',
    'ControlPersist=no',
    '-o',
    'ServerAliveInterval=5',
    '-o',
    'ServerAliveCountMax=3',
    '--',
    checkHostAlias(host),
    holdRequestWord,
  ];
}

/**
 * One request through the shared connection. `ControlMaster=no`: never
 * become a shared connection itself. When the shared connection's socket
 * is gone, ssh would quietly open a connection of its own instead; the
 * `ProxyCommand` that fails makes such a connection fail at once, so a
 * request only ever travels over the shared connection (ssh uses the
 * proxy command only for a connection of its own, never through a shared
 * one).
 */
export function requestArguments(
  host: string,
  controlPath: string,
  word: LinkRequestWord,
): string[] {
  return [
    ...commonOptions(controlPath),
    '-o',
    'ControlMaster=no',
    '-o',
    'ProxyCommand=false',
    '--',
    checkHostAlias(host),
    word,
  ];
}

/** `ssh -G HOST`: print the configuration ssh would use, without connecting. */
export function resolveArguments(host: string): string[] {
  return ['-G', '--', checkHostAlias(host)];
}

/** The host names that mean this machine's loopback. */
const loopbackNames = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Check what `ssh -G HOST` printed: the entry must lead to this machine's
 * loopback (where the device's forwarded port is) and use no proxy.
 * Returns that destination, to be pinned on every connection.
 */
export function checkResolvedConfiguration(host: string, output: string): LinkDestination {
  const settings = new Map<string, string>();
  for (const line of output.split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0) {
      settings.set(line.slice(0, space).toLowerCase(), line.slice(space + 1).trim());
    }
  }

  const hostName = settings.get('hostname') ?? '';
  if (!loopbackNames.has(hostName)) {
    throw Error(
      `--linked-desktop ${host}: the Host entry leads to "${hostName}"; it must lead to ` +
        "the device's forwarded port on this machine (HostName 127.0.0.1)",
    );
  }

  for (const proxy of ['proxycommand', 'proxyjump']) {
    const value = settings.get(proxy);
    if (value !== undefined && value !== 'none') {
      throw Error(`--linked-desktop ${host}: the Host entry must not use a proxy (${proxy})`);
    }
  }

  const port = settings.get('port') ?? '';
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65_535) {
    throw Error(`--linked-desktop ${host}: the Host entry has no valid Port`);
  }
  return { hostName, port };
}

/**
 * The environment of every ssh the link starts: only what ssh needs to
 * find its configuration and keys. Nothing else of the listener's
 * environment exists for a `SendEnv` in ~/.ssh/config to send to the device.
 */
export function sshEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const name of ['HOME', 'PATH', 'USER', 'LOGNAME']) {
    const value = environment[name];
    if (value !== undefined) {
      kept[name] = value;
    }
  }
  return kept;
}
