# Temporary GitHub test (delete after)

Check whether this cloud session can open and edit a pull request. Report each step's exact result (HTTP status and any error message). Do not touch any other file or branch.

1. `git checkout -b claude/ghtest-$(date +%s)`, create `ghtest.txt` containing `test`, commit it, and `git push -u origin HEAD`. Note the branch name.
2. Create a draft PR with REST, not `gh pr`: `gh api -X POST repos/akv-iu/outreach-lite/pulls -f title='ghtest (delete me)' -f head=<branch> -f base=main -f body='first body' -F draft=true`. Note the PR number. If `gh api` fails, try the built-in GitHub tools if you have any, and say which worked.
3. Edit its description: `gh api -X PATCH repos/akv-iu/outreach-lite/pulls/<n> -f body='second body'`, then read it back with `gh api repos/akv-iu/outreach-lite/pulls/<n> --jq .body`.
4. Clean up: `gh api -X PATCH repos/akv-iu/outreach-lite/pulls/<n> -f state=closed` and `git push origin --delete <branch>`.
5. Finish with a summary: push OK?, create PR OK?, edit body OK?, close OK?, delete branch OK?
