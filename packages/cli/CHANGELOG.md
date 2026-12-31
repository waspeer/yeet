# Changelog

All notable changes to the `@waspeer/yeet` command-line client.

## 0.3.0 (unreleased)

### Behaviour change: several files give one link

`yeet upload a.wav b.wav` now uploads **one zip** (`yeet-<YYYYMMDD-HHMMSS>.zip`)
and prints **one link**. Before 0.3.0 it uploaded each file on its own and
printed one link per file.

- Scripts that read one URL per file from stdout get a single URL now. To
  keep one link per file, call `yeet upload` once per file, e.g.
  `for f in *.wav; do yeet upload "$f"; done`.
- A macOS Finder Quick Action (or any other wrapper) that passes all selected
  files to a single `yeet upload` now gets one zip link for the selection.
  Run it once per file to keep the old behaviour.
- One file is still uploaded as it is, without a zip.

### New: zips of several files or a folder

- `yeet upload <folder>` uploads `<folder>.zip`, with the folder as its single
  top-level folder; `yeet upload <file1> <file2> …` uploads
  `yeet-<YYYYMMDD-HHMMSS>.zip`.
- The zip is made while it uploads. Already-compressed files (audio, video,
  photos, archives) are stored, the rest is compressed; `--store` compresses
  nothing (faster for media).
- `.DS_Store` is left out, empty folders are kept, symbolic links to folders,
  links to nothing and link loops are skipped with a note, and names are made
  safe for Windows (`:` becomes `_`, with a note). Two names that would clash
  in the zip (ignoring case) are an error naming both.
- No size cap: a compressed zip that could come out larger than about 5.2 GB
  (the most the server accepts without knowing the size up front) is written
  to a temporary file in `$TMPDIR` first, then uploaded. It needs free disk
  space for about the size of the files plus 256 MiB (checked first; the message suggests `--store` when it is
  short), and the file is always deleted: on success, on an error, on Ctrl-C,
  SIGTERM or SIGHUP. `--store` never needs a temporary file.
- The temporary-file threshold follows the server's limit for uploads of
  unknown size, lowered from 150 to 100 parts (about 5.2 GB instead of
  7.8 GB). A pre-release 0.3.0 build that streams up to 7.8 GB gets its zip
  refused at `complete` by a current server when it ends up over 100 parts
  (the upload is then deleted); update the CLI.
- If anything goes wrong part-way (a file that cannot be read or changes while
  it is read, a network failure, Ctrl-C), the upload is deleted and never
  completed: a link never points to half a zip.
- Ctrl-C cancels and deletes the upload (exit 130); a second Ctrl-C, or a
  Ctrl-C after any other failure, quits at once. SIGTERM (exit 143) and SIGHUP
  (exit 129) cancel the same way.

### Other changes since 0.2.0

- `yeet list` fetches every page of a large listing, keeps what it fetched
  when a later page fails, and says when only part of the uploads is shown.
- `yeet delete` finishes deleting an upload the server deletes in several
  requests.
- Retries honour the server's Retry-After, and messages say when to try again.
- `yeet login` words a wrong token and rate limiting for login.
- `--expires` is at most 365 days.
- The progress line fits the terminal's width, also after a resize: on a
  narrow terminal it shortens the name (counting wide CJK and emoji
  characters as two columns) and leaves out the file count, the speed and
  the sizes, in that order, instead of wrapping and repeating at every
  update.
- Compressing a large file on a slow connection no longer fills the memory.
  On Node 20 and 22 (and 24 before 24.19, 26 before 26.4) the whole file could
  be read ahead of the upload: 2.4 GB of memory for a 2 GiB file at 25 MB/s,
  now about 0.4 GB for any size. The percentage follows the upload there too,
  instead of jumping to 100% early.
- The percentage never goes backwards. It went back when a part was retried
  (the bytes its failed try had sent were taken off), and in a compressed zip
  that is streamed, whose progress assumed that every zip byte stood for the
  same share of the input.

## 0.2.0 and earlier

See the git history.
