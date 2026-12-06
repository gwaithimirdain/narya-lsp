(* Where to show a parse error.  Narya reports it on the first token the parser could not use, or
   for some errors nowhere at all.  When that token is the start of the next command or the end of
   the file, it is not the mistake: the command before it is incomplete, and marking a correct
   command on a later line is confusing.  All offsets are byte offsets into the document. *)

let starts_with text i s =
  i >= 0 && i + String.length s <= String.length text && String.sub text i (String.length s) = s

let is_space c = c = ' ' || c = '\t' || c = '\n' || c = '\r'

(* The end of the incomplete command in text[start, stop), where [stop] is where the parser
   stopped: back over whitespace and over any comments, which Narya's lexer attaches to the token
   before them.  A command that parsed comes with its range from the parser; one that did not has
   none, so this has to know Narya's comment syntax (a backtick to the end of the line, and nested
   {` ... `} blocks). *)
let rec command_end text start stop =
  let stop = ref stop in
  while !stop > start && is_space text.[!stop - 1] do
    decr stop
  done;
  let stop = !stop in
  if stop - start >= 2 && starts_with text (stop - 2) "`}" then (
    (* A block comment, possibly nested: find its opening {`. *)
    let depth = ref 1 in
    let i = ref (stop - 2) in
    while !i >= start && !depth > 0 do
      decr i;
      if !i >= start then
        if starts_with text !i "`}" then incr depth else if starts_with text !i "{`" then decr depth
    done;
    if !i < start then stop else command_end text start !i)
  else
    (* A line comment starts at a backtick that is not part of {` or `}. *)
    let line_start =
      match String.rindex_from_opt text (stop - 1) '\n' with
      | Some n when n + 1 > start -> n + 1
      | _ -> start in
    let rec backtick i =
      if i >= stop then None
      else if
        text.[i] = '`'
        && (i = 0 || text.[i - 1] <> '{')
        && (i + 1 >= String.length text || text.[i + 1] <> '}')
      then Some i
      else backtick (i + 1) in
    if stop <= start then stop
    else
      match backtick line_start with
      | Some i -> command_end text start i
      | None -> stop

(* The 1-based number of the line that contains byte [pos]. *)
let line_number text pos =
  let n = ref 1 in
  for i = 0 to min pos (String.length text) - 1 do
    if text.[i] = '\n' then incr n
  done;
  !n

(* Place a parse error in the command that starts at [start], given the diagnostic Narya reported
   for it.
   - An unexpected token inside the command: that token, as reported.
   - The next command's keyword, or the end of the file: the incomplete command itself, with a
     note saying where the parser stopped.
   - No location: the first line of the command. *)
let place (text : string) (start : int) (d : Session.diag) : Session.diag =
  let len = String.length text in
  match d.range with
  | None ->
      let stop = Option.value ~default:len (String.index_from_opt text (min start len) '\n') in
      { d with range = Some (start, stop) }
  | Some (s, e) ->
      (* Narya reports an error at the end of the file as an empty range after everything, trailing
         whitespace and comments included. *)
      let at_eof = s >= len in
      let token = if s <= e && e <= len then String.sub text s (e - s) else "" in
      if s <= start || not (at_eof || List.mem token Session.command_keywords) then d
      else
        let what =
          if at_eof then "the end of the file"
          else Printf.sprintf "\"%s\" on line %d" token (line_number text s) in
        {
          d with
          message =
            Printf.sprintf
              "%s\nThis command is incomplete: the parser reached %s before it was finished."
              d.message what;
          range = Some (start, command_end text start s);
          related = Some ((s, e), "the parser stopped here");
        }
