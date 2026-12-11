Review the work you just committed on `{{branch}}`, as a strict reviewer would.

1. Read the full diff: `git diff main...{{branch}}`.
2. Take the acceptance criteria of the issue one at a time. For each, check
   that the code satisfies it exactly as written, including edge cases the
   wording implies, and that a test shows it.
3. Run the tests and the checks again:

   ```
   {{test}}
   ```

   ```
{{gate}}
   ```

   {{run}}

4. Fix every problem you find and commit the fixes on `{{branch}}`.

When nothing needed fixing, reply with exactly `REVIEW: CLEAN` on the last
line. Otherwise describe what you fixed.
