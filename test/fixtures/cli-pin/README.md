# Native checks for the pinned engine

Build the CLI from the commit in `third_party/unswell.pin`. Copy
`web/samples/ai-flavored.md` to `playground.md` in a clean directory.
Use `unswell check --report text:out.txt --report json:out.json playground.md`
to capture the reports. Save the index block through the line starting with
"The index is the highest" as `ai-flavored.index.txt` and the first document's
`ai_sounding.wording_highlights` as `wording.json`.

Save the output of `unswell fix --write --quiet playground.md` as
`ai-flavored.fix.txt` and the resulting file as `ai-flavored.fixed.md`.

`low.md` is the public-domain ripgrep FAQ excerpt by Andrew Gallant
(Unlicense) used as `plainProse` in the engine's `ai_sounding_test.go`.
The revised playground sample now exercises a page with high wording
and no mechanical marks. This historical sample retains low-page coverage.
