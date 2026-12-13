# hypercrawl

Notes for coding agents and contributors.

- Build, test and run commands are in the root `package.json` and `README.md`.
- Run `npm run typecheck` and the relevant `npm test -- <path>` before opening a pull request.
- Never commit secrets, `.env` files, `hosted.json` or saved browser sessions.
- Keep provider credentials in environment variables; nothing in the code should name a
  specific deployment, host or account.
