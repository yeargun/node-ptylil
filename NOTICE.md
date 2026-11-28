# Notice

@itslil/node-pty reimplements the API and unix behaviour of node-pty
(https://github.com/microsoft/node-pty). The type shapes in `types/node-pty.d.ts`, the termios
defaults, the environment handling and the event semantics follow node-pty, which is:

Copyright (c) 2012-2015, Christopher Jeffrey (MIT License)
Copyright (c) 2016, Daniel Imms (MIT License)
Copyright (c) 2018, Microsoft Corporation (MIT License)

No node-pty source code is included. node-pty is used as a devDependency only, for behaviour
comparison in the tests.
