// Temporary Windows diagnostic. Never merge.
// Prints the security descriptor of directories made four ways, as the comparison test reads it and as Windows holds it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createPrivateDirectory, windowsPowerShellEnvironment } from './shared/platform-files.js';
import { createPrivateBatch as batch } from './test/helpers/owned-fixtures.mjs';
import { createPrivateBatch as unprotectedBatch } from './test/helpers/owned-fixtures-w520-inherited-acl.mjs';

const EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const powershell = (script) => {
  const done = spawnSync(EXE, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`],
    { encoding: 'utf8', env: windowsPowerShellEnvironment(), timeout: 60_000 });
  return `${done.stdout}${done.status === 0 ? '' : `\nstatus=${done.status} ${done.stderr}`}`.trim();
};
const quote = (value) => `'${value.replaceAll("'", "''")}'`;

const dump = (label, dir) => {
  console.log(`===== ${label}`);
  console.log(powershell([
    `$d=[System.IO.Directory]::GetAccessControl(${quote(dir)})`,
    "'compared-by-test (GetAccessControl, Access|Owner|Group): ' + $d.GetSecurityDescriptorSddlForm('Access,Owner,Group')",
    `'Get-Acl .Sddl: ' + (Get-Acl -LiteralPath ${quote(dir)}).Sddl`,
    "$raw=New-Object System.Security.AccessControl.RawSecurityDescriptor($d.GetSecurityDescriptorBinaryForm(),0)",
    "'control flags: ' + $raw.ControlFlags",
    "'AreAccessRulesProtected: ' + $d.AreAccessRulesProtected",
    "$d.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { 'ace: ' + $_.IdentityReference.Value + ' ' + $_.FileSystemRights + ' inherited=' + $_.IsInherited + ' flags=' + $_.InheritanceFlags }",
    `'icacls:'; icacls ${quote(dir)}`,
  ].join('; ')));
};

// The descriptor each script hands to CreateDirectory, before Windows sees it.
for (const [label, protect] of [['creator descriptor, protected', '$acl.SetAccessRuleProtection($true,$false); '], ['creator descriptor, protection line removed', '']]) {
  console.log(`===== ${label}`);
  console.log(powershell(`$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetOwner($me); ${protect}$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))); 'sddl: ' + $acl.GetSecurityDescriptorSddlForm('Access,Owner'); $raw=New-Object System.Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorBinaryForm(),0); 'control flags: ' + $raw.ControlFlags`));
}

console.log('PSVersion', powershell('$PSVersionTable.PSVersion.ToString()'), 'node', process.version);
dump('temp root', os.tmpdir());
const product = path.join(os.tmpdir(), `w520-product-${randomBytes(8).toString('hex')}`);
createPrivateDirectory(product);
dump('createPrivateDirectory (product)', product);
const [first] = batch(os.tmpdir(), 1);
dump('batch', first.dir);
const [open] = unprotectedBatch(os.tmpdir(), 1);
dump('batch without the protection line', open.dir);
dump('mkdtempSync', fs.mkdtempSync(path.join(os.tmpdir(), 'w520-plain-')));
