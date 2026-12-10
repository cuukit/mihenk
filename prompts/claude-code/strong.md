You are working in a git repository on the branch `main`. Resolve the issue
below completely, on your own: nobody will answer questions while you work.

# {{title}}

{{issue}}

## How to work

1. Read the code the issue touches before you change it.
2. Create the branch `{{branch}}` from `main` and do all your work on it.
3. Implement the change. Follow the patterns the repository already uses.
4. Run the repository's tests and make them pass:
{{buildNote}}
   ```
   {{test}}
   ```

5. Run every check a careful developer runs before opening a pull request, and
   make each one pass:

   ```
{{gate}}
   ```
{{gateNote}}
6. {{run}}
7. Go through the acceptance criteria one by one. For each, point to the code
   that satisfies it and to a test that shows it. Add tests where a criterion
   has none.
8. Commit your work on `{{branch}}` with a clear message. Leave no uncommitted
   changes. Do not push.

If the issue cannot be resolved as written (it contradicts itself or leaves a
decision only its author can make), do not guess: commit nothing and end your
reply with the question you need answered.
