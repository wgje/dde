# NanoFlow Development Examples

Terms that distinguish reusable development examples from a user's normal workspace.

## Language

**Development Demo workspace**:
A persistent workspace containing representative fake projects, where edits remain visible after a refresh. It is separate from the real-user workspace; an explicit reset returns it to the current default examples.
_Avoid_: Direct preview, test account

**Direct preview**:
A link to a real UI component in one named example state, with a fresh, temporary copy of fake data each time it opens. Interactions here do not alter the Development Demo workspace or real-user data.
_Avoid_: Development Demo workspace, screenshot

**Preview example**:
A named example of a real component and its visible state or interaction result, suitable for opening through a Direct preview.
_Avoid_: Mock screen, replacement UI
