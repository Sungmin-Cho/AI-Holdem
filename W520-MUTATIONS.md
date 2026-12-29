# Temporary Windows-only mutation run. Never merge.

Each mutant is a copy of the helper and of its test file. Only the named test failing with the named message counts.

| Mutant | Change to the helper | Aimed test | Expected failure |
|---|---|---|---|
| inherited-acl | the batch ACL is not protected from inheritance | Windows: a directory of a batch has the owner, group and DACL createPrivateDirectory gives | strictEqual of two SDDL strings: the batch one has no D:P and carries inherited ACEs |
| enotempty-swallowed | ENOTEMPTY of an unused pool directory is ignored on win32 | the cleanup does not empty a pooled directory that something was written into, and says so | output does not match /owned fixture cleanup failed/ |
| no-exit2 | the script no longer refuses an existing name | Windows: the batch script refuses a name that is taken | Missing expected exception, or an error that does not match /status=2 / |

The unmutated test file runs first as the baseline: all its cases must pass.
