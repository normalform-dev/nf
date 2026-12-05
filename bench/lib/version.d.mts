// Types of version.mjs, for the unit tests.
export interface HarnessVersion {
  commit: string | null;
  modified: boolean | null;
  package_version: string | null;
}
export declare function harnessVersion(root: string): HarnessVersion;
