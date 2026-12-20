# Learn suggestions

Applied inline by the calling command once its work is verified. `<dir>` is `docs.learningsDirPattern` from `downbeat.ts config`. At most one suggestion per invocation.

Triggers:
- /debug: a confirmed fix after three or more investigation passes, a root cause outside the symptom's file, or an environment, configuration, build or race cause.
- /qa --fix: a fixed category also in either previous report, or a configuration, build or environment fix.
- /review: a `recurring` blocker or major whose defect class matches the resolved prior finding its entry describes.

Skip routine and style fixes, entries `<dir>/INDEX.md` already holds, and unconfirmed causes. A gotcha keeps the symptom verbatim and names a cause only once its falsifying test ran, else `cause unknown`.

Caps (`<dir>/.caps.json`, day and ISO-week counters): 3 per day, 10 per week. A suggested save increments them and commits the file with the entry.

Ask once, with the final report: `Worth a /learn? <category>: "<sentence>" (tags: <paths>) [y/n/edit]`. y/edit → `/learn "<text>" --tag=<category>`.
