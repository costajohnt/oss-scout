# Classify the git operations in a shell command line (stdin).
# Prints one line per git push / rebase found:
#   push    plain push           push-elsewhere  plain push with -C/--git-dir
#   force   push that overwrites without a lease (--force, -f, -fu, +refspec)
#   lease   push --force-with-lease only
#   rebase  a rebase that starts (not --abort/--continue/--skip/...)
#
# Looks at each command on its own, including those inside $(...) and
# subshells, and ignores quoted text, comments, redirects and heredoc bodies.
# A guardrail against accidents, not a security boundary: `sh -c "..."`,
# aliases and scripts still get past it.
#
# Run with LC_ALL=C: macOS awk aborts on a lone byte of a UTF-8 character.

function classify(words, n,   i, j, w, c, prefixed, elsewhere, name, force, lease, noopts) {
  # Env assignments, shell keywords and wrapper programs before git, with the
  # wrapper's own options: `timeout 60 git`, `sudo -u me git`, `env -u X git`.
  for (i = 1; i <= n; i++) {
    w = words[i]
    if (w ~ /^[A-Za-z_][A-Za-z0-9_]*=/ || w ~ /^(!|\{|if|then|else|elif|while|until|do)$/) continue
    if (w ~ /^(.*\/)?(time|command|builtin|env|exec|nohup|sudo|timeout|xargs|nice|stdbuf|caffeinate)$/) { prefixed = 1; continue }
    if (prefixed && w ~ /^-[A-Za-z]$/ && words[i + 1] !~ /^(-.*|(.*\/)?git)$/) { i++; continue }
    if (prefixed && (w ~ /^-/ || w ~ /^[0-9.]+[smhd]?$/)) continue
    break
  }
  if (i > n || words[i] !~ /^(.*\/)?git$/) return
  for (i++; i <= n && words[i] ~ /^-/; i++) {
    w = words[i]
    if (w == "-C" || w == "--git-dir" || w == "--work-tree") { elsewhere = 1; i++ }
    else if (w == "-c" || w == "--namespace" || w == "--config-env") i++
    else if (w ~ /^--(git-dir|work-tree)=/) elsewhere = 1
  }
  name = words[i++]
  if (name == "rebase") {
    for (; i <= n; i++) if (words[i] ~ /^--(abort|continue|skip|quit|edit-todo|show-current-patch)$/) return
    print "rebase"
    return
  }
  if (name != "push") return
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

# Position P is just after "<<": queue the heredoc's delimiter.
function heredoc_start(   c, q, d) {
  heredoc_dash[++heredocs] = (ch[P] == "-")
  if (ch[P] == "-") P++
  while (ch[P] == " " || ch[P] == "\t") P++
  for (; P <= N; P++) {
    c = ch[P]
    if (q != "") { if (c == q) q = ""; else d = d c }
    else if (c == "'" || c == "\"") q = c
    else if (c == "\\") d = d ch[++P]
    else if (c ~ /[ \t\n;&|()<>]/) break
    else d = d c
  }
  heredoc_end[heredocs] = d
}

# Position P is just after a newline: skip the bodies of queued heredocs.
function heredoc_skip(   k, line) {
  for (k = 1; k <= heredocs; k++) {
    while (P <= N) {
      line = ""
      for (; P <= N && ch[P] != "\n"; P++) {
        if (heredoc_dash[k] && line == "" && ch[P] == "\t") continue
        if (length(line) < 200) line = line ch[P]
      }
      P++
      if (line == heredoc_end[k]) break
    }
  }
  heredocs = 0
}

# Read commands from P up to `close_` (")", "`" or "" for the end of input).
function commands(close_,   words, n, word, inword, drop, dq, c, flush, end_) {
  n = 0; word = ""; inword = 0; drop = 0; dq = 0
  while (P <= N) {
    c = ch[P++]
    flush = 0; end_ = 0
    if (c == "\\") {
      if (ch[P] != "\n") { word = word ch[P]; inword = 1 }
      P++
    } else if (c == "\"") { dq = !dq; inword = 1 }
    else if (c == "$" && ch[P] == "(" && ch[P + 1] == "(") {
      for (P += 2; P <= N && !(ch[P] == ")" && ch[P + 1] == ")"); P++);
      P += 2; inword = 1
    } else if (c == "$" && ch[P] == "(") { P++; commands(")"); word = word "$"; inword = 1 }
    else if (c == "`" && close_ != "`") { commands("`"); word = word "$"; inword = 1 }
    else if (dq) { if (length(word) < 200) word = word c }
    else if (c == "'") {
      for (; P <= N && ch[P] != "'"; P++) if (length(word) < 200) word = word ch[P]
      P++; inword = 1
    } else if (c == "#" && !inword) { while (P <= N && ch[P] != "\n") P++ }
    else if (c == "<" || c == ">" || (c == "&" && ch[P] == ">")) {
      if (word ~ /^[0-9]+$/) { word = ""; inword = 0 }  # the 2 of 2>
      flush = 1
      if (c == "<" && ch[P] == "<" && ch[P + 1] != "<") { P++; heredoc_start() }
      else if (ch[P] == "(") { P++; commands(")") }
      else { while (ch[P] ~ /^[<>&|]$/) P++; drop = 2 }
    } else if (c == " " || c == "\t" || c == "\r") flush = 1
    else if (c == "(") { flush = 1; end_ = 1 }
    else if (c == ")" || c == ";" || c == "&" || c == "|" || c == "\n" || c == "`") { flush = 1; end_ = 1 }
    else { if (length(word) < 200) word = word c; inword = 1 }

    if (flush && inword) {
      if (drop == 1) drop = 0  # a redirect's target
      else words[++n] = word
      word = ""; inword = 0
    }
    if (drop == 2) drop = 1
    if (end_) {
      classify(words, n)
      n = 0; drop = 0
      if (c == "\n" && heredocs) heredoc_skip()
      if (c == "(") commands(")")
      if (c == close_) return
    }
  }
  if (inword && !drop) words[++n] = word
  classify(words, n)
}

{ input = input $0 "\n" }

END {
  # An array, because substr() on a long string is slow in some awks.
  N = split(input, ch, "")
  P = 1
  commands("")
}
