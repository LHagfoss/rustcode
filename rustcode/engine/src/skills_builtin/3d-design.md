---
name: 3d-design
description: Create, show, inspect or resize a parametric 3D object for printing with RustCode and Open Maker.
triggers: 3d design, 3d object, 3d model, 3d print, cad model
keywords: CAD, STL, STEP, 3MF, printable, Open Maker
---

Use the RustCode plugin on this thread's machine. Check `rc plugins list`. If off, ask for approval through `rc tools call manage_capabilities '{"kind":"plugin","action":"enable","name":"3d-design"}'`. Without the thread bridge, use ask_question to request explicit approval to run `rc plugins enable 3d-design` (Open Maker from GitHub with Python and CAD libraries, 2 GB). Stop on refusal. Never install through a shell script.

Default to inline. When the user wants a live view, before drawing run `rc tools call manage_capabilities '{"kind":"plugin","action":"show","name":"3d-design","arguments":{"view":"panel"}}'` through the thread bridge. Use "inline" for live chat. For an existing model add design and version to arguments. If no bridge is attached, offer the saved inline block instead. For a live build, save meaningful intermediate revisions of the same design.

Read `rc plugins tools` for schemas. Run `rc plugins call 3d-design how_to_draw '{}'` once before drawing. Use the same command with the tool name and JSON arguments for draw, look and check. Use list_designs and read_design before editing, resize for dimensions. Retain the design id. Include the exact rustcode-3d fenced block from draw or resize in the reply. Mention dimensions, assumptions and unresolved issues. Do not claim visual inspection without seeing the image.
