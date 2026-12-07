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
 * to expect (HostKeyAlias, known_hosts). It is read once, at start, with
 * `ssh -G` (`checkResolvedConfiguration`): it must lead to this machine's
 * loopback without a proxy. From its answer only those settings (with the
 * host-key policy: RevokedHostKeys, HostKeyAlgorithms, CASignatureAlgorithms,
 * RequiredRSASize;
 * a KnownHostsCommand is refused) are copied
 * into a private configuration file (`privateConfiguration`), and every ssh
 * of the link reads that file alone (`-F`): nothing else of the user's or
 * the system's SSH configuration applies (no SendEnv or SetEnv, no
 * LocalCommand, no proxy), and editing ~/.ssh/config later cannot send a
 * reconnect elsewhere. The options below keep the connection from ever
 * asking a question and require the device's host key to be known.
 */

import { existsSync } from 'node:fs';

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
function commonOptions(controlPath: string, configuration: string): string[] {
  return [
    // The private configuration file only (see the module comment).
    '-F',
    configuration,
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
  configuration: string,
): string[] {
  return [
    ...commonOptions(controlPath, configuration),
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
  configuration: string,
  word: LinkRequestWord,
): string[] {
  return [
    ...commonOptions(controlPath, configuration),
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

/** The settings of the checked Host entry that the link uses. */
export interface LinkConfiguration {
  hostName: string;
  port: string;
  /** Absent only when `ssh -G` printed none (it always does). */
  user: string | undefined;
  identityFiles: string[];
  identitiesOnly: string;
  hostKeyAlias: string | undefined;
  userKnownHostsFiles: string[];
  globalKnownHostsFiles: string[];
  /** Host keys that must never be trusted again (RevokedHostKeys). */
  revokedHostKeys: string | undefined;
  /** Which kinds of host keys and certificate signatures are accepted. */
  hostKeyAlgorithms: string | undefined;
  caSignatureAlgorithms: string | undefined;
  /** The smallest RSA key accepted, in bits (RequiredRSASize). */
  requiredRsaSize: string | undefined;
}

/**
 * A value copied into the private configuration: no white space, quotes,
 * backslash, comment sign or control character, so it reads back as
 * exactly one value.
 */
const plainValue = /^[^\s"'\\#\u0000-\u001f\u007f]{1,1024}$/;

/**
 * Check what `ssh -G HOST` printed: the entry must lead to this machine's
 * loopback (where the device's forwarded port is) and use no proxy. Returns
 * the settings the link uses, every one of them a plain value.
 */
export function checkResolvedConfiguration(host: string, output: string): LinkConfiguration {
  const settings = new Map<string, string[]>();
  for (const line of output.split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0) {
      const name = line.slice(0, space).toLowerCase();
      const values = settings.get(name) ?? [];
      values.push(line.slice(space + 1).trim());
      settings.set(name, values);
    }
  }
  const one = (name: string): string | undefined => settings.get(name)?.[0];

  const hostName = one('hostname') ?? '';
  if (!loopbackNames.has(hostName)) {
    throw Error(
      `--linked-desktop ${host}: the Host entry leads to "${hostName}"; it must lead to ` +
        "the device's forwarded port on this machine (HostName 127.0.0.1)",
    );
  }

  for (const proxy of ['proxycommand', 'proxyjump']) {
    const value = one(proxy);
    if (value !== undefined && value !== 'none') {
      throw Error(`--linked-desktop ${host}: the Host entry must not use a proxy (${proxy})`);
    }
  }

  const port = one('port') ?? '';
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65_535) {
    throw Error(`--linked-desktop ${host}: the Host entry has no valid Port`);
  }

  // Several known_hosts files are printed on one line, separated by spaces.
  const fileList = (name: string): string[] =>
    (one(name) ?? '').split(' ').filter((value) => value !== '');

  const configuration: LinkConfiguration = {
    hostName,
    port,
    user: one('user'),
    identityFiles: settings.get('identityfile') ?? [],
    identitiesOnly: one('identitiesonly') ?? 'no',
    hostKeyAlias: one('hostkeyalias'),
    userKnownHostsFiles: fileList('userknownhostsfile'),
    globalKnownHostsFiles: fileList('globalknownhostsfile'),
    revokedHostKeys: one('revokedhostkeys'),
    hostKeyAlgorithms: one('hostkeyalgorithms'),
    caSignatureAlgorithms: one('casignaturealgorithms'),
    requiredRsaSize: one('requiredrsasize'),
  };
  if (
    configuration.requiredRsaSize !== undefined &&
    !/^[0-9]{1,5}$/.test(configuration.requiredRsaSize)
  ) {
    throw Error(`--linked-desktop ${host}: the Host entry's RequiredRSASize is not a number`);
  }

  // A command that supplies host keys cannot be copied as a plain value,
  // and leaving it out would change which keys are trusted: refused.
  const knownHostsCommand = one('knownhostscommand');
  if (knownHostsCommand !== undefined && knownHostsCommand !== 'none') {
    throw Error(`--linked-desktop ${host}: the Host entry must not use a KnownHostsCommand`);
  }

  // `ssh -G` prints the known-hosts files on one line, expanded to absolute
  // paths and without quotes, so a path with a space in it cannot be told
  // apart from two paths. Every part must be an absolute path (or `none`);
  // a split path leaves a part that is not, or two parts that together name
  // an existing file: refused. A `%` would be expanded once more when the
  // private configuration is read: refused too.
  const trustFiles = [...configuration.userKnownHostsFiles, ...configuration.globalKnownHostsFiles];
  if (configuration.revokedHostKeys !== undefined) {
    trustFiles.push(configuration.revokedHostKeys);
  }
  const ambiguous = Error(
    `--linked-desktop ${host}: the known-hosts files of the Host entry cannot be told ` +
      'apart (a path with a space or a %?); use plain paths',
  );
  for (const file of trustFiles) {
    if (file === 'none') {
      continue;
    }
    if (!file.startsWith('/') || file.includes('%')) {
      throw ambiguous;
    }
  }
  for (const files of [configuration.userKnownHostsFiles, configuration.globalKnownHostsFiles]) {
    for (let index = 0; index + 1 < files.length; index += 1) {
      if (existsSync(`${files[index]} ${files[index + 1]}`)) {
        throw ambiguous;
      }
    }
  }

  const values = [
    configuration.identitiesOnly,
    ...configuration.identityFiles,
    ...configuration.userKnownHostsFiles,
    ...configuration.globalKnownHostsFiles,
  ];
  if (configuration.hostKeyAlias !== undefined) {
    values.push(configuration.hostKeyAlias);
  }
  if (configuration.user !== undefined) {
    values.push(configuration.user);
  }
  if (configuration.revokedHostKeys !== undefined) {
    values.push(configuration.revokedHostKeys);
  }
  if (configuration.hostKeyAlgorithms !== undefined) {
    values.push(configuration.hostKeyAlgorithms);
  }
  if (configuration.caSignatureAlgorithms !== undefined) {
    values.push(configuration.caSignatureAlgorithms);
  }
  for (const value of values) {
    if (!plainValue.test(value)) {
      throw Error(
        `--linked-desktop ${host}: a setting of the Host entry is not a plain value ` +
          '(white space, quotes or # in a user name or file name)',
      );
    }
  }
  return configuration;
}

/** The private configuration file: one Host entry with the checked settings. */
export function privateConfiguration(host: string, configuration: LinkConfiguration): string {
  const lines = [
    `Host ${checkHostAlias(host)}`,
    `  HostName ${configuration.hostName}`,
    `  Port ${configuration.port}`,
  ];
  if (configuration.user !== undefined) {
    lines.push(`  User ${configuration.user}`);
  }
  lines.push(`  IdentitiesOnly ${configuration.identitiesOnly}`);
  for (const file of configuration.identityFiles) {
    lines.push(`  IdentityFile ${file}`);
  }
  if (configuration.hostKeyAlias !== undefined) {
    lines.push(`  HostKeyAlias ${configuration.hostKeyAlias}`);
  }
  if (configuration.userKnownHostsFiles.length > 0) {
    lines.push(`  UserKnownHostsFile ${configuration.userKnownHostsFiles.join(' ')}`);
  }
  if (configuration.globalKnownHostsFiles.length > 0) {
    lines.push(`  GlobalKnownHostsFile ${configuration.globalKnownHostsFiles.join(' ')}`);
  }
  if (configuration.revokedHostKeys !== undefined && configuration.revokedHostKeys !== 'none') {
    lines.push(`  RevokedHostKeys ${configuration.revokedHostKeys}`);
  }
  // The host-key policy of the entry, as ssh resolved it: the private
  // configuration accepts no other kind of host key than the original.
  if (configuration.hostKeyAlgorithms !== undefined) {
    lines.push(`  HostKeyAlgorithms ${configuration.hostKeyAlgorithms}`);
  }
  if (configuration.caSignatureAlgorithms !== undefined) {
    lines.push(`  CASignatureAlgorithms ${configuration.caSignatureAlgorithms}`);
  }
  if (configuration.requiredRsaSize !== undefined) {
    lines.push(`  RequiredRSASize ${configuration.requiredRsaSize}`);
  }
  return lines.join('\n') + '\n';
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
