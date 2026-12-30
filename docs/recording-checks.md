# Windows recording checks

Test the installed plugin in OpenCode after a full exit and restart. Use a blank draft and leave the microphone idle before each test.

1. Click **Dictate**. The main button should show **Opening mic…** until the first microphone frame arrives. Cancel during startup and verify that recording never begins.
2. Click again. Once **Stop** appears, say a short phrase. Verify that the draft stays unchanged and no level meter appears. Stop and check that the final text appears exactly once.
3. Start another recording while a longer one is transcribing. Verify that both results arrive in order.
4. Switch chats during recording. Verify that the microphone stops and only the original chat gets the transcript.
5. Check the first and last words of a known phrase. Compare accuracy against a reference transcript using the same microphone, input level, language and glossary settings.

Measure the time to the first frame separately from the time from Stop to final text. Report cold and warm runs separately.
