Output packages/dsh-plugin/assets/drycommit-demo.gif

# Prerequisite: run "pnpm build" before recording ("vhs demo/drycommit-demo.tape").
Require node
Require vhs

Set Shell "zsh"
Set FontSize 15
Set Width 1140
Set Height 430
Set Padding 22
Set WindowBar Colorful
Set BorderRadius 10
Set Theme "Catppuccin Mocha"
Set Framerate 15
Set TypingSpeed 40ms

Type "node demo/run-live-demo.mjs"
Enter
Wait+Screen@60s /Zero unintended writes\./
Sleep 2.5s
