# Classify the git operations in a shell command line (stdin).
# Prints one line per git push / rebase found:
#   push    plain push           push-elsewhere  plain push with -C/--git-dir
#   force   push that overwrites without a lease (--force, -f, -fu, +refspec)
#   lease   push --force-with-lease only
#   rebase  a rebase that starts (not --abort/--continue/--skip/...)
# Looks at each command on its own, so another program's -f does not count.
# A guardrail against accidents, not a security boundary: `sh -c "..."`,
# aliases and scripts still get past it.

function flush_word() { if (inword) words[++n] = word; word = ""; inword = 0 }
function flush_command() { flush_word(); classify(); n = 0 }

function classify(   i, w, elsewhere, sub_, force, lease, noopts, c, j) {
  i = 1
  # Env assignments, shell keywords and simple prefixes before the program.
  while (i <= n && (words[i] ~ /^[A-Za-z_][A-Za-z0-9_]*=/ || words[i] ~ /^(!|\{|if|then|else|elif|while|until|do|time|command|env|exec|nohup|sudo)$/)) i++
  if (i > n || words[i] !~ /^(.*\/)?git$/) return
  for (i++; i <= n && words[i] ~ /^-/; i++) {
    w = words[i]
    if (w == "-C" || w == "--git-dir" || w == "--work-tree") { elsewhere = 1; i++ }
    else if (w == "-c" || w == "--namespace" || w == "--config-env" || w == "--exec-path") i++
    else if (w ~ /^--(git-dir|work-tree)=/) elsewhere = 1
  }
  sub_ = words[i++]
  if (sub_ == "rebase") {
    for (; i <= n; i++) if (words[i] ~ /^--(abort|continue|skip|quit|edit-todo|show-current-patch)$/) return
    print "rebase"
    return
  }
  if (sub_ != "push") return
  for (; i <= n; i++) {
    w = words[i]
    if (!noopts && w ~ /^-/) {
      if (w == "--") noopts = 1
      else if (w == "--force") force = 1
      else if (w == "--no-force") force = 0
      else if (w ~ /^--force-with-lease/) lease = 1
      else if (w ~ /^--(push-option|repo|receive-pack|exec)$/) i++
      else if (w ~ /^-[A-Za-z]/) {
        for (j = 2; j <= length(w); j++) {
          c = substr(w, j, 1)
          if (c == "f") force = 1
          # -o takes the rest of the group, or the next word, as its value.
          if (c == "o") { if (j == length(w)) i++; break }
        }
      }
    } else if (w ~ /^\+/) force = 1
  }
  print force ? "force" : lease ? "lease" : elsewhere ? "push-elsewhere" : "push"
}

# Split into commands and words. Returns 1 when a quote is left open.
function scan(text, quotes,   i, c, q, len) {
  len = length(text); q = ""; n = 0; word = ""; inword = 0
  for (i = 1; i <= len; i++) {
    c = substr(text, i, 1)
    if (q != "") {
      if (c == q) q = ""
      else if (c == "\\" && q == "\"") { i++; word = word substr(text, i, 1) }
      else word = word c
    } else if (c == "\\") {
      i++
      if (substr(text, i, 1) != "\n") { word = word substr(text, i, 1); inword = 1 }
    } else if (quotes && (c == "'" || c == "\"")) { q = c; inword = 1 }
    else if (!quotes && (c == "'" || c == "\"")) continue
    else if (c ~ /[;&|()\n`]/) flush_command()
    else if (c ~ /[ \t\r]/) flush_word()
    else { word = word c; inword = 1 }
  }
  if (q != "") return 1
  flush_command()
  return 0
}

{ input = input $0 "\n" }

# An unbalanced quote (an apostrophe in a heredoc) would hide what follows it,
# so read the text again with quotes ignored.
END { if (scan(input, 1)) scan(input, 0) }
