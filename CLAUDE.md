# browser-mcp

## Versions and releases

- The version is set only in `package.json`; the server reads it from there.
- Publish a GitHub release only for a major or minor version (`1.0.0`,
  `0.3.0`). A patch version (`0.2.1`) gets a version bump and a tag, not a
  release. Its changes go in the notes of the next minor or major release.
- Release notes cover everything since the previous release, patch versions
  included: a summary of the release, then breaking changes with how to update
  calls (old call next to new call), new features, and fixes. Write them for
  an agent or person updating their calls, and don't name the projects that
  use browser-mcp.
- Tag as `v<version>` with an annotated tag, push the tag, then create the
  release with `gh release create v<version> --notes-file <file>`.
