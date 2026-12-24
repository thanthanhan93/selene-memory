---
name: shot
description: Read the screenshot on the clipboard (copy a region with Cmd+Ctrl+Shift+4 first)
disable-model-invocation: true
allowed-tools: Read
---
!`f=/tmp/agent-shot.png; rm -f $f; osascript -e "write (the clipboard as «class PNGf») to (open for access POSIX file \"$f\" with write permission)" >/dev/null 2>&1; [ -s $f ] && pbcopy </dev/null && echo captured || echo "no image"`

On "no image", ask for a Cmd+Ctrl+Shift+4 capture and stop; else Read /tmp/agent-shot.png and answer: $ARGUMENTS
