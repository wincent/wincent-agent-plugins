# Contributing

## Use Jujutsu

If previously cloned with Git, turn into a colocated Jujutsu repo with:

```
jj git init
```

Otherwise, clone directly with Jujutsu (assuming `git.colocate = true`):

```
jj git clone git@github.com:wincent/wincent-agent-plugins
```

Assuming you have two remotes, `origin` for `git.wincent.dev` and `github` for GitHub:

```
jj config set --repo git.fetch '["origin", "github"]'
jj config set --repo git.push '["origin", "github"]'
jj bookmark track main@github
```
