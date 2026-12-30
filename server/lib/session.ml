(* Driving Narya as a library one command at a time, the way ProofGeneral does over a pipe, but
   with structured results.  Shared by the probe and the server. *)

(* Narya's Core has an Options of its own. *)
module Lsp_options = Options
open Core

(* A diagnostic, flattened to what an editor needs.  Ranges are byte offsets.  [hole] is the name of
   the hole, such as "?0", when the message is the goal of a hole.  [related] is another place that
   the message is about, with a note saying how. *)
type diag = {
  severity : string;
  code : string;
  message : string;
  range : (int * int) option;
  hole : string option;
  related : ((int * int) * string) option;
  (* The file the message is about, when that is not the document: one that the command was
     importing when the message was emitted (see [collecting]).  Its range, if Narya gave one, is
     then in that file, so it is not kept as [range], but named in the message. *)
  file : string option;
}

let diag_of (d : Reporter.Code.t Asai.Diagnostic.t) : diag =
  let severity =
    match d.severity with
    | Hint -> "hint"
    | Info -> "info"
    | Warning -> "warning"
    | Error -> "error"
    | Bug -> "bug" in
  (* A location in a file, not in the text we gave the parser: an imported file. *)
  let elsewhere =
    match d.explanation.loc with
    | Some r -> (
        match Asai.Range.source r with
        | `File path -> Some (path, (fst (Asai.Range.split r)).line_num)
        | `String _ -> None)
    | None -> None in
  let range =
    match (d.explanation.loc, elsewhere) with
    | Some r, None -> Some (Asai.Range.begin_offset r, Asai.Range.end_offset r)
    | _ -> None in
  let hole =
    match d.message with
    | Reporter.Code.Hole (n, _) -> Some n
    | _ -> None in
  {
    severity;
    code = Reporter.Code.short_code d.message;
    message =
      (let message = Format.asprintf "%t" d.explanation.value in
       match elsewhere with
       | Some (path, line) -> Printf.sprintf "%s\n(in %s, line %d)" message path line
       | None -> message);
    range;
    hole;
    related = None;
    file = Option.map fst elsewhere;
  }

let shift_diag n d =
  let shift (s, e) = (s + n, e + n) in
  {
    d with
    range = Option.map shift d.range;
    related = Option.map (fun (r, m) -> (shift r, m)) d.related;
  }

let range_json (s, e) : Yojson.Safe.t = `List [ `Int s; `Int e ]

let diag_json d : Yojson.Safe.t =
  `Assoc
    [
      ("severity", `String d.severity);
      ("code", `String d.code);
      ("message", `String d.message);
      ( "range",
        match d.range with
        | Some r -> range_json r
        | None -> `Null );
      ( "hole",
        match d.hole with
        | Some h -> `String h
        | None -> `Null );
      ( "related",
        match d.related with
        | Some (r, m) -> `Assoc [ ("range", range_json r); ("message", `String m) ]
        | None -> `Null );
      ( "file",
        match d.file with
        | Some f -> `String f
        | None -> `Null );
    ]

(* What Narya defined for itself when the type theory was fixed, once it is: see [builtins]. *)
let theory_names : Parser.Scope.trie option ref = ref None
let current_instant () = Origin.Origin.to_string (Origin.Origin.current ())

(* Start Narya in interactive mode with hole numbers displayed, as in ProofGeneral mode.  [args]
   are Narya's command-line options (see options.ml); if they are not valid, nothing is run.

   The type theory is not installed here.  Narya fixes it at the first command that depends on
   it: from the "option" command of the document, if that came first, or else from [args] or the
   defaults (see [before_theory]).  Until then there are no universes. *)
let setup ~(args : string list) (f : unit -> unit) : (unit, string) Result.t =
  match Lsp_options.configure args with
  | Error msg -> Error msg
  | Ok () -> (
      (* The editor checks files that may be unsaved or half-edited, so don't leave compiled
         versions of them (or of what they import) on disk.  Existing compiled files are still
         loaded. *)
      Top.no_write_compiled := true;
      (* Narya checks the options once more as it starts, those that only it can check (the names
         given to -variables, say), and reports what is wrong on stderr. *)
      match
        Top.run_top
          ~install_hott:(fun () ->
            let names = Hott.install () in
            theory_names := Some names;
            names)
          (fun () ->
            (* Narya names the variables it has to invent (those of the term that split proposes,
               say) 𝑥, 𝑦, ...: letters that cannot be typed.  That term goes into the user's file,
               so use plain ones, unless the file names its own with -variables; Narya still keeps
               them apart from the variables in scope. *)
            Parser.Display.modify (fun s ->
                {
                  s with
                  holes = `With_number;
                  variables =
                    (if !Top.variables = None then [ "x"; "y"; "z"; "w"; "u"; "v" ] else s.variables);
                });
            f ())
      with
      | () -> Ok ()
      | exception Top.Exit -> Error "Narya does not accept them")

(* Run [f] and return what echo, synth and about output during it.  By default Narya prints that
   to stdout, which would corrupt the JSON stream of a server talking over stdio, so we collect it
   instead, formatted as Narya would print it. *)
let capture_output f =
  let buf = Buffer.create 64 in
  let saved = !Parser.Command.echo_output in
  (Parser.Command.echo_output :=
     fun doc ->
       PPrint.ToBuffer.pretty 1.0 (Parser.Display.columns ()) buf doc;
       Buffer.add_string buf "\n\n");
  let result = Fun.protect f ~finally:(fun () -> Parser.Command.echo_output := saved) in
  (result, Buffer.contents buf)

(* Run [f] and collect what it reports: the diagnostics it emits, the errors it reports, and the
   fatal error that ends it, if any.

   Since Narya's multiple-error framework (PR #177), an error is reported as a "mortal" effect and
   checking goes on where it can, so that a command can report several errors before it fails; the
   fatal error that then ends the command is "silent" (E0006 or E0002): bookkeeping that the errors
   were already reported, not a message for the user.  Only [Reporter.run] handles the effects.
   [Reporter.try_with] sees just the fatal error, and the real messages reach the next handler
   out, the one in [Top.run_top], which prints them to stderr and makes the process exit with an
   error at the end.  This is what bin/narya.ml does around each ProofGeneral command. *)
let collecting (f : unit -> 'a) : ('a, diag) result * diag list =
  let diags = ref [] in
  (* The files being loaded, innermost first: Narya says when it starts loading a file that is
     imported and when it has finished, and what it emits in between is about that file.  The two
     messages themselves belong to the file as well.  When loading fails there is no second
     message, and the error is about the file too. *)
  let loading = ref [] in
  let record (d : Reporter.Code.t Asai.Diagnostic.t) =
    (match d.message with
    | Reporter.Code.Loading_file file -> loading := file :: !loading
    | _ -> ());
    (if not (Reporter.is_silent d) then
       let diag = diag_of d in
       let file =
         match (diag.file, !loading, d.message) with
         | None, file :: _, _ -> Some file
         (* A file loaded from its compiled version is not announced first. *)
         | None, [], Reporter.Code.File_loaded (file, _) -> Some file
         | file, _, _ -> file in
       diags := { diag with file } :: !diags);
    match (d.message, !loading) with
    | Reporter.Code.File_loaded _, _ :: rest -> loading := rest
    | _ -> () in
  let result =
    Reporter.run ~emit:record ~mortal:record
      ~fatal:(fun errs d ->
        (* A command that fails only because something it depends on failed has nothing to
           report: what it depends on was reported where it failed (see [keep_failed]).  Failing
           with only silent errors otherwise would be a bug in Narya; this makes it an anomaly
           that says so. *)
        let d = if Reporter.is_dependent d then d else Reporter.not_all_silent "command" errs d in
        record d;
        Error (diag_of d))
      (fun () -> Ok (f ())) in
  (result, List.rev !diags)

(* What executing one command produced.  For a solve command, [holes] are relative to the start of
   the solving term, as in ProofGeneral mode, and [term_offset] is where that term starts in the
   command; otherwise they are absolute in the parsed text and [term_offset] is 0.
   [reformatted] is the command pretty-printed, which for solve is just the solving term. *)
type result = {
  ok : bool;
  diags : diag list;
  output : string;
  holes : (int * int * int) list;
  term_offset : int;
  parenthesized : bool;
  reformatted : string;
}

(* The command pretty-printed, at Narya's own width so that files it formatted are left unchanged.
   Printing can fail on its own, which shouldn't count against the command, so it runs under a
   handler of its own that drops whatever it reports. *)
let reformat cmd : string =
  Reporter.run ~emit:ignore ~mortal:ignore ~fatal:(fun _ _ -> "") @@ fun () ->
  let buf = Buffer.create 64 in
  let doc, _ = Parser.Command.pp_command cmd in
  PPrint.ToBuffer.pretty 1.0 (Parser.Display.columns ()) buf doc;
  Buffer.contents buf

(* What is known of the value of a variable, or of an argument, without computing: a variable of
   the context, by its level; a field of one, which is what a variable of a tuple pattern stands
   for; or a constructor applied to such things, once a match has refined it. *)
type shape =
  | Variable of Value.level
  | Projection of Value.level * string
  | Con of string * shape list
  | Opaque

let rec shape : type mode. (mode, Energy.kinetic) Value.value -> shape = function
  | Neu { head = Live (Var { level; deg; _ }); args = Emp; _ }
    when Option.is_some (Dim.is_id_deg deg) -> Variable level
  | Constr (c, dim, args) -> (
      match Dim.D.compare_zero dim with
      | Pos _ -> Opaque
      | Zero ->
          Con
            ( Core.Constr.to_string c,
              List.map
                (fun (Value.Modal (_, xs) : (_, _, _) Value.modal_value_cube) ->
                  shape (Dim.CubeOf.find_top xs))
                args ))
  | _ -> Opaque

(* What the variables of a context that can be written are, outermost first.  A match adds
   variables at the inner end, and changes what those before them are: in the suc. k branch of a
   match on n, n is suc. k.  So the position of a variable in this list stays the same further
   inside, which its level does not. *)
let shapes : type mode a b. (mode, a, b) Ctx.t -> shape list =
 fun ctx ->
  let one i =
    Reporter.try_with ~fatal:(fun _ -> Opaque) @@ fun () ->
    match Ctx.lookup ctx (i, None) with
    | Found (Lookup { result = `Field (level, f); _ }) -> Projection (level, Field.to_string f)
    | Found (Lookup { value; _ }) -> shape value.tm
    | Aliased { value; _ } -> shape value.tm in
  List.map one (Util.Bwv.to_list (Util.Bwv.all_indices (Ctx.raw_length ctx)))

(* The arguments that the constant being defined has been applied to, up to the first field, as
   positions in the context.  Narya keeps them while it checks a case tree (see Core.Status).
   None if one of them is not the value of a variable of the context, or has a dimension. *)
let argument_positions : type hmode mode a b any fail energy.
    (mode, a, b) Ctx.t -> (hmode, mode, any, fail, energy) Value.apps -> int list option =
 fun ctx apps ->
  let rec go : type hmode mode any fail energy.
      (hmode, mode, any, fail, energy) Value.apps -> shape list -> shape list =
   fun apps args ->
    match apps with
    | Emp -> args
    | Snoc (rest, Arg (_, xs, _)) -> (
        match Dim.D.compare_zero (Dim.CubeOf.dim xs) with
        | Zero -> go rest (shape (Dim.CubeOf.find_top xs).tm :: args)
        | Pos _ -> go rest (Opaque :: args))
    | Snoc (rest, Field _) -> go rest []
    | Snoc (rest, Inst _) -> go rest args
    | Act (rest, _, _) -> go rest args in
  let known = List.mapi (fun i s -> (i, s)) (shapes ctx) in
  (* Two arguments can have the same value; the variables are mostly in the same order. *)
  let rec find last = function
    | [] -> Some []
    | Opaque :: _ -> None
    | arg :: rest -> (
        let same = List.filter (fun (_, s) -> s = arg) known in
        match (List.find_opt (fun (i, _) -> i > last) same, same) with
        | Some (i, _), _ | None, (i, _) :: _ ->
            Option.map (fun is -> i :: is) (find (max i last) rest)
        | None, [] -> None) in
  find (-1) (go apps [])

(* The [argument_positions] of each hole, by its number.  The status that Narya keeps with a hole
   has the arguments only when the hole is itself a part of the case tree, and not when it is
   inside a term, as in "suc. ?".  So they are noted while the hole is checked, from the last
   place in the case tree that checking went through.  A hole number that is used again, after an
   undo, is noted again. *)
let hole_arguments : (int, int list) Hashtbl.t = Hashtbl.create 64

(* Run a command, and note the arguments for the holes it makes.  Those in the solution of a hole
   that was inside a term have the arguments of that one. *)
let noting_arguments (cmd : Parser.Command.Command.t) (f : unit -> 'a) : 'a =
  let outer =
    match cmd with
    | Solve { number; _ } -> Hashtbl.find_opt hole_arguments number
    | _ -> None in
  let noted = ref [] in
  let last = ref (fun () -> outer) in
  let handle : type mode a b s.
      (mode, b, s) Status.status -> (mode, a, b) Ctx.t -> a Raw.check Asai.Range.located -> unit =
   fun status ctx tm ->
    (match status with
    | Potential (Constant _, apps, _) -> last := fun () -> argument_positions ctx apps
    | _ -> ());
    match tm.value with
    | Hole { num; _ } -> noted := (num, !last ()) :: !noted
    | _ -> () in
  let result = Annotate.run ~ctx:{ handle } f in
  List.iter
    (fun (num, arguments) ->
      match arguments with
      | Some positions -> Hashtbl.replace hole_arguments !num positions
      | None -> Hashtbl.remove hole_arguments !num)
    !noted;
  result

let execute cmd : result =
  let holes = ref [] in
  let term_offset = ref 0 in
  let (result, diags), output =
    capture_output @@ fun () ->
    collecting @@ fun () ->
    let offset, hs = noting_arguments cmd @@ fun () -> Top.Execute.execute_command cmd in
    let offset = Option.value ~default:0 offset in
    term_offset := offset;
    holes := List.map (fun (h, s, e) -> (h, s - offset, e - offset)) hs in
  let ok = Result.is_ok result in
  {
    ok;
    diags;
    output;
    holes = !holes;
    term_offset = !term_offset;
    parenthesized = ok && Parser.Command.parenthesized cmd;
    reformatted = (if ok then reformat cmd else "");
  }

let result_fields ~before ~after r : (string * Yojson.Safe.t) list =
  [
    ("instant_before", `String before);
    ("instant_after", `String after);
    ("ok", `Bool r.ok);
    ("diagnostics", `List (List.map diag_json r.diags));
    ("output", `String r.output);
    ("holes", `List (List.map (fun (h, s, e) -> `List [ `Int h; `Int s; `Int e ]) r.holes));
    ("term_offset", `Int r.term_offset);
    ("parenthesized", `Bool r.parenthesized);
    ("reformatted", `String r.reformatted);
  ]

(* Run a complete command given as a string, as ProofGeneral does for solve, split, echo and
   synth.  Returns the instants before and after it. *)
let command (text : string) : (string * string * result, diag) Result.t =
  match collecting (fun () -> Top.Execute.parse_interactive text) with
  | Error d, _ -> Error d
  | Ok (_, None), _ ->
      Error
        {
          severity = "error";
          code = "";
          message = "empty command";
          range = None;
          hole = None;
          related = None;
          file = None;
        }
  | Ok (_, Some { value = cmd; _ }), _ ->
      let before = current_instant () in
      let r = execute cmd in
      Ok (before, current_instant (), r)

(* The goals of all open holes, re-evaluated in the current state, as "show holes" reports them. *)
let goals () : diag list =
  match command "show holes" with
  | Ok (_, _, r) -> List.filter (fun d -> d.hole <> None) r.diags
  | Error _ -> []

(* Undo interactive commands until we are back at the given instant. *)
let undo_to (target : string) : (unit, string) Result.t =
  match (int_of_string_opt target, int_of_string_opt (current_instant ())) with
  | Some t, Some now when t > now -> Error "cannot undo to an instant in the future"
  | Some _, Some _ ->
      let rec go () =
        if current_instant () = target then Ok ()
        else
          match Origin.Origin.undo () with
          | `Ok -> go ()
          | `No_past -> Error "nothing more to undo"
          | `Not_interactive -> Error "not in interactive mode" in
      go ()
  | _ -> Error "not an interactive instant"

(* The tokens that start a command.  They are reserved words, so they can't occur inside a term. *)
let command_keywords =
  [
    "about";
    "axiom";
    "chdir";
    "def";
    "display";
    "echo";
    "end";
    "export";
    "fmt";
    "import";
    "notation";
    "option";
    "quit";
    "section";
    "show";
    "solve";
    "split";
    "synth";
    "undo";
  ]

(* A command ends at the first token that can't continue it, which the parser doesn't look at
   until it is asked for the next command.  So in "echo f (x) )" the parser is content with "echo f
   (x)", and the stray ")" is an error of the *next* parse, by which time the echo has already been
   executed.  ProofGeneral doesn't behave like that (it sends the whole text up to the next command
   as one command, which then fails), and it is not what a user expects.  So we look at the
   lookahead token ourselves: if it can't start a command, the next parse is bound to fail there,
   and we report that failure now, as an error in this command, without executing it. *)
let stray_token text p : diag option =
  let a, b = Parser.Command.Parse.C.Lex_and_parse.range p in
  let a, b = Fmlib_parse.Position.(byte_offset a, byte_offset b) in
  if a < b && b <= String.length text && not (List.mem (String.sub text a (b - a)) command_keywords)
  then
    Some
      {
        severity = "error";
        code = Reporter.Code.short_code (Parse_error "");
        message = "parse error: invalid syntax";
        range = Some (a, b);
        hole = None;
        related = None;
        file = None;
      }
  else None

type exec =
  | Eof
  (* [start] is where the command that failed to parse begins.  The parser reports it before it
     parses the command, as the range of the Bof pseudo-command (see [exec_at]). *)
  | Parse_error of { diag : diag; start : int }
  (* [start] and [stop] are the command's range, from its first token to the end of its last one:
     the comments after it and the lookahead token are outside it. *)
  | Command of { start : int; stop : int; before : string; after : string; result : result }

(* The texts given to the parser for the commands that changed Narya's state, with the instants
   before and after each.  Narya remembers where a name was defined as a range in the text it was
   parsing, and for a name defined in the document that text is the rest of the document as it was
   at the time, starting wherever the processed region ended: offsets in it mean nothing later.
   But the text is this very string, so it tells which command defined the name, and the editor
   knows where that command is now. *)
let parsed : (string * string * string) list ref = ref []

type place =
  (* In a file that was imported, at these byte offsets. *)
  | In_file of string * (int * int)
  (* In the document, by the command that ran between these two instants. *)
  | In_document of { before : string; after : string }

let place_of (loc : Asai.Range.t) : place option =
  match Asai.Range.source loc with
  | `File path -> Some (In_file (path, (Asai.Range.begin_offset loc, Asai.Range.end_offset loc)))
  | `String { content; _ } ->
      List.find_map
        (fun (text, before, after) ->
          if text == content then Some (In_document { before; after }) else None)
        !parsed

(* A constructor or a field, by its name without the dot. *)
type member = Constructor of string | Field of string

(* The constructors and fields of the datatype, codatatype or record that a definition is, under
   the abstractions over its parameters. *)
let rec members : type mode a s. (mode, a, s) Core.Term.term -> member list = function
  | Lam (_, _, _, body) -> members body
  | Canonical (Data { constrs; _ }) ->
      List.map (fun (c, _) -> Constructor (Core.Constr.to_string c)) (Bwd.Bwd.to_list constrs)
  | Canonical (Codata { fields; _ }) ->
      Util.Bwd_extra.to_list_map
        (fun (Core.Term.CodatafieldAbwd.Entry (f, _)) -> Field (Core.Field.to_string f))
        fields
  | _ -> []

(* Where the name under the cursor was defined, if Narya knows, in the scope after the commands
   processed so far.
   - A constant or a notation: where it was defined.
   - A constructor ("suc.") or a field (".fst", ".trr.p"): Narya does not record where those were
     declared, and which type one belongs to depends on the type of the term around it.  So this
     gives, for every type in scope that has a constructor or field of that name, where the type
     was defined, and the name to look for from there on.
   This knows nothing of local variables: a variable that shadows a constant is taken for it. *)
let definition (name : string) : member option * place list =
  let n = String.length name in
  let member =
    if n > 1 && name.[n - 1] = '.' then Some (Constructor (String.sub name 0 (n - 1)))
    else if n > 1 && name.[0] = '.' then
      (* A higher field is written with a suffix, as in ".trr.p". *)
      Some (Field (List.nth (String.split_on_char '.' name) 1))
    else None in
  match member with
  | None -> (
      match Parser.Scope.resolve (String.split_on_char '.' name) with
      | Some ((_, Some loc), ()) -> (None, Option.to_list (place_of loc))
      | _ -> (None, []))
  | Some m ->
      let has_member c =
        (* A constant whose definition failed has none to look at. *)
        Reporter.try_with ~fatal:(fun _ -> false) @@ fun () ->
        match Core.Global.find_const c with
        | Definition { tm = `Defined tm; _ } -> List.mem m (members tm)
        | _ -> false in
      let places =
        Parser.Scope.Trie.to_seq (Parser.Scope.get_visible ())
        |> Seq.filter_map (fun (_, ((data, loc), ())) ->
            match (data, loc) with
            | `Constant c, Some loc when has_member c -> place_of loc
            | _ -> None)
        |> List.of_seq
        |> List.sort_uniq compare in
      (member, places)

(* Whether [name] could be a name, so that it can be put in a command: no whitespace and none of
   the characters that end a name. *)
let is_name (name : string) : bool =
  name <> ""
  && String.for_all
       (fun c ->
         not (List.mem c [ ' '; '\t'; '\n'; '\r'; '('; ')'; '['; ']'; '{'; '}'; '`'; '"'; '?' ]))
       name

(* The type of the constant called [name], as synth prints it ("f\n  : A → B"), if it has one.  A
   local variable is not known here; one that shadows a constant is taken for it. *)
let type_of (name : string) : string option =
  if not (is_name name) then None
  else
    match command ("synth " ^ name) with
    | Ok (_, _, { ok = true; output; _ }) when String.trim output <> "" -> Some (String.trim output)
    | _ -> None

(* What kind of thing a definition is: a datatype, a codatatype or record, or anything else. *)
let rec kind_of : type mode a s. (mode, a, s) Core.Term.term -> string = function
  | Lam (_, _, _, body) -> kind_of body
  | Canonical (Data _) -> "data"
  | Canonical (Codata _) -> "record"
  | _ -> "function"

(* The constants in scope, each with its kind: "data", "record", "function" or "axiom". *)
let symbols () : (string * string) list =
  Parser.Scope.Trie.to_seq (Parser.Scope.get_visible ())
  |> Seq.filter_map (fun (path, ((data, _), ())) ->
      match data with
      | `Constant c ->
          Reporter.try_with ~fatal:(fun _ -> None) @@ fun () ->
          let kind =
            match Core.Global.find_const c with
            | Definition { tm = `Defined tm; _ } -> kind_of tm
            | Definition { tm = `Axiom; _ } -> "axiom" in
          Some (String.concat "." path, kind)
      | `Notation _ -> None)
  |> List.of_seq

(* A term that would solve a hole, and how it was found.  [suggest] gives what can be read off the
   goal and the context: "intro" (what the goal's type calls for), "refl" (of a side of the goal,
   when it is an identity type), "constructor" (of the goal's datatype), "match" (on a variable of
   the context), "context" (a variable of the context, alone or applied to holes), "field" (a
   field of a variable of the context, or a field of that, likewise) and "recursive" (a call of
   the constant being defined, on something smaller).  [search]
   looks through the constants in scope as well: "complete" is a term without holes, "partial" one
   that leaves holes. *)
type suggestion = { kind : string; term : string }

(* The variables of a hole's context, outermost first: the name of each, where that is what the
   name means at the hole, so not if it is shadowed; and what it is. *)
let hole_context (hole : int) : (string option * shape) list =
  Reporter.try_with ~fatal:(fun _ -> []) @@ fun () ->
  let (Global.Found_hole { vars; termctx; _ }) = Global.find_hole hole in
  let rec in_scope = function
    | [] -> []
    | Some x :: inner when List.mem (Some x) inner -> None :: in_scope inner
    | x :: inner -> x :: in_scope inner in
  List.combine (in_scope (Util.Bwv.to_list vars)) (shapes (Norm.eval_ctx termctx))

(* The name of something in a context, if it has one there: the outermost if there are several. *)
let name_of (context : (string option * shape) list) (s : shape) : string option =
  if s = Opaque then None
  else List.find_map (fun (name, s') -> if s' = s then name else None) context

(* The variables of a hole's context that a term can use, innermost first: not those that have a
   value, like m in a branch of a match on m, which is no longer something to compute with there,
   nor is there anything to tell apart by matching on it.  (This leaves out the variables bound
   by let as well.)  But a name whose value is only another variable is as good as that one, which
   may have no other: in "match n, m [ suc. n, m ↦ ? ]" the second m stands for the first.  Each
   variable is given under one name. *)
let usable_variables (hole : int) : string list =
  let context = hole_context hole in
  List.rev
    (List.filter_map
       (fun (name, s) ->
         match s with
         | (Variable _ | Projection _) when name <> None && name_of context s = name -> name
         | _ -> None)
       context)

(* The constants that were being defined where a hole is: the hole is part of their definitions. *)
let hole_owners (hole : int) : string list =
  Reporter.try_with ~fatal:(fun _ -> []) @@ fun () ->
  let (Global.Found_hole { beingdefined; _ }) = Global.find_hole hole in
  List.map
    (fun (c, ()) -> String.concat "." (Parser.Scope.name_of c))
    (Constant.Map.bindings beingdefined)

(* The constructors of the datatype that a hole's goal is, if it is one, each with the number of
   its arguments. *)
let goal_constructors (hole : int) : (string * int) list =
  Reporter.try_with ~fatal:(fun _ -> []) @@ fun () ->
  let (Global.Found_hole { termctx; ty; _ }) = Global.find_hole hole in
  let ctx = Norm.eval_ctx termctx in
  let ety = Norm.eval_term (Ctx.env ctx) ty in
  match View.view_type ety "suggest" with
  | Canonical (_, Data { constrs; _ }, _, _) ->
      List.map
        (fun (c, Value.Dataconstr { ty; _ }) ->
          (Core.Constr.to_string c ^ ".", List.length (Term.pi_names ty)))
        (Bwd.Bwd.to_list constrs)
  | _ -> []

(* What a search knows of a type without comparing it to anything: the name at its head.

   For the type of a constant this is read off the type as it was written, under its function
   types: [arity] is how many arguments it takes before its result.  The head of the result is
   [Rigid] when it is a datatype, a record, a codatatype or an axiom, which no computation turns
   into anything else; [Universe] for Type; and [Any] when it cannot be told without computing:
   a variable bound by the type itself (as in (A : Type) → A → A), a constant that is defined to
   be something, an identity type.  So [Any] is always the safe answer. *)
type key = Any | Universe | Rigid of Constant.t

(* For a goal it is read off the type after computing: a universe, a function type, a type with
   a constant at its head (canonical, or stuck on an axiom), one with a variable at its head, or
   something else. *)
type goal = Unknown | Sort | Function | Head of Constant.t | Variable

let const_rigid (c : Constant.t) : bool =
  Reporter.try_with ~fatal:(fun _ -> false) @@ fun () ->
  match Global.find_const c with
  | Definition { tm = `Axiom; _ } -> true
  | Definition { tm = `Defined tm; _ } -> kind_of tm <> "function"

let rec head_key : type mode a s. (mode, a, s) Term.term -> key = function
  | Const c -> if const_rigid c then Rigid c else Any
  | App (_, fn, _, _, _) -> head_key fn
  | Inst (_, tm, _) -> head_key tm
  | UU _ -> Universe
  | _ -> Any

let rec result_key : type mode a. int -> (mode, a, Energy.kinetic) Term.term -> int * key =
 fun n -> function
  | Pi { cods; _ } -> (
      match Dim.D.compare_zero (Term.CodCube.dim cods) with
      | Pos _ -> (n, Any)
      | Zero ->
          let (Cod (_, cod)) = Term.CodCube.find_top cods in
          result_key (n + 1) cod)
  | tm -> (n, head_key tm)

let goal_of : type mode. (mode, Energy.kinetic) Value.value -> goal =
 fun ety ->
  Reporter.try_with ~fatal:(fun _ -> Unknown) @@ fun () ->
  let of_head : type m. (m, Energy.kinetic) Value.head -> goal = function
    | Const { name; _ } -> Head name
    | Var _ -> Variable
    | _ -> Unknown in
  match View.view_type ety "search" with
  | Canonical (_, UU _, _, _) -> Sort
  | Canonical (_, Pi _, _, _) -> Function
  | Canonical (h, _, _, _) -> of_head h
  | Neutral (h, _, _) -> of_head h

(* What the goal of a hole is. *)
let hole_goal (hole : int) : goal =
  Reporter.try_with ~fatal:(fun _ -> Unknown) @@ fun () ->
  let (Global.Found_hole { termctx; ty; _ }) = Global.find_hole hole in
  let ctx = Norm.eval_ctx termctx in
  goal_of (Norm.eval_term (Ctx.env ctx) ty)

(* Whether a constant could fit a goal, as far as their heads tell: on its own, or applied to
   arguments.  This only rules out; what is left is still checked. *)
let fits ~(applied : bool) (goal : goal) ((arity, key) : int * key) : bool =
  let enough = if applied then arity >= 1 else arity = 0 in
  match (goal, key) with
  | Unknown, _ | _, Any -> true
  | Function, _ -> if applied then arity >= 2 else arity >= 1
  | Sort, Universe -> enough
  | Head c, Rigid d -> enough && Constant.Constant.compare c d = 0
  | (Sort | Variable), Rigid _ | (Head _ | Variable), Universe -> false

let open_hole_numbers () : int list =
  Reporter.try_with ~fatal:(fun _ -> []) @@ fun () ->
  Bwd.Bwd.to_list (Global.all_holes ())
  |> List.map (fun (Global.Found_hole { meta; _ }) -> Meta.hole_number meta)

(* Whether a term would solve a hole: what the solve command does to check it, in the state the
   hole was created in, but as a trial, which Narya backtracks whatever comes of it.  So nothing
   is left of the attempt: not the solution, and not the numbers of the holes in the term.  (The
   solve command itself cannot be run as a trial, since it goes back in time on its own, which a
   trial may not; and it cannot be undone, since it does not make an instant.)  This follows the
   Solve case of Parser.Command.execute, and has to be kept in line with it. *)
let attempt ~(synth : bool) (hole : int) (term : string) : goal list option =
  let checked () =
    match Top.Execute.parse_interactive (Printf.sprintf "solve %d 0 := %s" hole term) with
    | _, Some { value = Parser.Command.Command.Solve { tm = Wrap tm; _ }; _ } ->
        let (Global.Found_hole { instant; meta; termctx; ty; status; vars; beingdefined; _ }) =
          Global.find_hole hole in
        let ok = ref None in
        ignore
          ( Global.rewind_command ~holes_allowed:(Ok ()) instant @@ fun () ->
            (* The holes of the term are new ones, and their goals are what a search goes on
               with.  They are gone with the trial, so they are looked at inside it. *)
            let wanted = (not synth) && String.contains term '?' in
            let before = if wanted then open_hole_numbers () else [] in
            (ok :=
               Result.to_option
               @@ Result.map (fun ((goals, _, _), _) -> goals)
               @@ Control.trial
               @@ fun () ->
               let ptm = Parser.Postprocess.process vars tm in
               let ctx = Norm.eval_ctx termctx in
               let ety = Norm.eval_term (Ctx.env ctx) ty in
               Global.with_owner_of meta @@ fun () ->
               Positivity.run ~beingdefined @@ fun () ->
               Positivity.scope @@ fun () ->
               if not synth then (
                 ignore (Check.check status ctx ptm ety);
                 if not wanted then []
                 else
                   Reporter.try_with ~fatal:(fun _ -> []) @@ fun () ->
                   Bwd.Bwd.to_list (Global.all_holes ())
                   |> List.filter_map (fun (Global.Found_hole { meta; termctx; ty; _ }) ->
                       let n = Meta.hole_number meta in
                       if List.mem n before then None
                       else
                         let ctx = Norm.eval_ctx termctx in
                         Some (n, goal_of (Norm.eval_term (Ctx.env ctx) ty)))
                   |> List.sort compare
                   |> List.map snd)
               else
                 match ptm with
                 | { value = Synth tm; loc } ->
                     ignore (Check.synth status ctx (Asai.Range.locate_opt loc tm));
                     []
                 | _ -> Reporter.fatal (Anomaly "not a synthesizing term"));
            (None, fun _ -> None) );
        !ok
    | _ -> None in
  match collecting checked with
  | Ok ok, _ -> ok
  | Error _, _ | (exception Failure _) -> None

(* The goals of the holes of a term that would solve a hole, in the order they are written; none
   if they could not be told. *)
let solving (hole : int) (term : string) : goal list option =
  match attempt ~synth:false hole term with
  | Some goals ->
      let holes = String.fold_left (fun n c -> if c = '?' then n + 1 else n) 0 term in
      Some (if List.length goals = holes then goals else [])
  | None -> None

let would_solve hole term = attempt ~synth:false hole term <> None

(* Whether a term has a type at all where a hole is, whatever the goal: tried in the same way.  A
   term that can only be checked, like a constructor or a lambda, has none. *)
let would_synth hole term = attempt ~synth:true hole term <> None

(* The sides of a hole's goal, when it is an identity type or a higher one: the terms that it is
   instantiated at, as Narya prints them in the hole's context. *)
let goal_boundary (hole : int) : string list =
  Reporter.try_with ~fatal:(fun _ -> []) @@ fun () ->
  let (Global.Found_hole { termctx; ty; _ }) = Global.find_hole hole in
  let ctx = Norm.eval_ctx termctx in
  let ety = Norm.eval_term (Ctx.env ctx) ty in
  let found = ref [] in
  let one (x : _ Value.normal) =
    let printed = Reporter.print_to_string (Printable.PVal (ctx, x.tm)) in
    found := String.concat " " (String.split_on_char '\n' printed) :: !found in
  let collect tyargs = Dim.TubeOf.miter { it = (fun _ [ x ] -> one x) } [ tyargs ] in
  (* A type that is instantiated ends with its instantiation, whatever kind of type it is. *)
  (match ety with
  | Neu { args = Snoc (_, Inst (_, tyargs)); _ } -> collect tyargs
  | _ -> ());
  List.rev !found

let applied f n = String.concat " " (f :: List.init n (fun _ -> "?"))

(* The fields of the records and codatatypes in scope, as they are written: ".fst". *)
let fields () : string list =
  Parser.Scope.Trie.to_seq (Parser.Scope.get_visible ())
  |> Seq.filter_map (fun (_, ((data, _), ())) ->
      match data with
      | `Constant c -> (
          Reporter.try_with ~fatal:(fun _ -> None) @@ fun () ->
          match Core.Global.find_const c with
          | Definition { tm = `Defined tm; _ } ->
              Some
                (List.filter_map
                   (function
                     | Field f -> Some ("." ^ f)
                     | Constructor _ -> None)
                   (members tm))
          | _ -> None)
      | `Notation _ -> None)
  |> List.of_seq
  |> List.concat
  |> List.sort_uniq compare

(* The projections of the terms [bases] that have a type: "x .fst" for x in a record type.  Narya
   is not asked for the type of a term here, so which fields a term has is found by trying those
   in scope, [synths] saying whether a term has a type. *)
let projections ~(synths : string -> bool) ~(fields : string list) (bases : string list) :
    string list =
  List.concat_map (fun base -> List.filter synths (List.map (fun f -> base ^ " " ^ f) fields)) bases

(* Whether a hole is the value of a field, in a copattern match or a tuple that is part of a
   definition's case tree: where a corecursive call is guarded. *)
let hole_under_field (hole : int) : bool =
  Reporter.try_with ~fatal:(fun _ -> false) @@ fun () ->
  let (Global.Found_hole { status; _ }) = Global.find_hole hole in
  match status with
  | Kinetic -> false
  | Potential (_, apps, _) ->
      let rec go : type hmode mode any fail energy.
          (hmode, mode, any, fail, energy) Value.apps -> bool = function
        | Emp -> false
        | Snoc (_, Field _) -> true
        | Snoc (rest, Arg _) -> go rest
        | Snoc (rest, Inst _) -> go rest
        | Act (rest, _, _) -> go rest in
      go apps

(* Calls of the constants being defined where a hole is, on something smaller, that fit the goal:
   recursive and corecursive calls.  Narya does not check termination, and a hole in an argument
   is not found out by unification, so the arguments are given.  They are those that the constant
   has where the hole is (see [hole_arguments]), some of them replaced by something smaller.  An
   argument that a match has refined is a constructor there, and what is inside that is smaller:
   k, when n is suc. k.  When the hole is the value of a field, a field of the argument is too, as
   in "map A B f (s .tail)".  At least one is replaced, and the call has to check against the
   goal. *)
let recursive_calls (hole : int) : string list =
  let context = hole_context hole in
  let wrap x = if String.contains x ' ' then "(" ^ x ^ ")" else x in
  (* How something is written where the hole is, if it can be: by its name, or else, for a
     constructor, by what it is applied to. *)
  let rec written (s : shape) : string option =
    match (name_of context s, s) with
    | Some x, _ -> Some x
    | None, Con (c, args) ->
        let args = List.map written args in
        if List.mem None args then None
        else Some (wrap (String.concat " " ((c ^ ".") :: List.filter_map Fun.id args)))
    | None, _ -> None in
  (* What is inside a constructor. *)
  let rec inside = function
    | Con (_, args) -> args @ List.concat_map inside args
    | _ -> [] in
  let synths = would_synth hole and solves = would_solve hole in
  let fields = if hole_under_field hole then fields () else [] in
  (* What can stand for an argument, and whether that is something smaller. *)
  let choices (position : int) : (string * bool) list =
    let name, s = List.nth context position in
    let own = Option.to_list (if name <> None then name else written s) in
    let smaller = List.filter_map written (List.sort_uniq compare (inside s)) in
    List.map (fun x -> (x, false)) own
    @ List.map (fun x -> (x, true)) smaller
    @ List.map (fun x -> (wrap x, true)) (projections ~synths ~fields own) in
  let rec take n = function
    | x :: rest when n > 0 -> x :: take (n - 1) rest
    | _ -> [] in
  (* All the ways to choose, up to [limit] of them. *)
  let limit = 64 in
  let rec calls = function
    | [] -> [ ([], false) ]
    | position :: rest ->
        let tails = calls rest in
        take limit
          (List.concat_map
             (fun (term, changed) ->
               List.map (fun (terms, c) -> (term :: terms, changed || c)) tails)
             (choices position)) in
  match Hashtbl.find_opt hole_arguments hole with
  | None -> []
  | Some arguments when List.exists (fun i -> i >= List.length context) arguments -> []
  | Some arguments ->
      List.concat_map
        (fun owner ->
          if not (is_name owner) then []
          else
            (* Another constant of a mutual definition may take fewer. *)
            let arity =
              List.find_opt
                (fun n -> synths (applied owner n))
                (List.rev (List.init (List.length arguments) (fun i -> i + 1))) in
            match arity with
            | None -> []
            | Some n ->
                List.filter_map
                  (fun (terms, changed) ->
                    let term = String.concat " " (owner :: terms) in
                    if changed && solves term then Some term else None)
                  (calls (take n arguments)))
        (hole_owners hole)

(* Suggestions are collected in the order they are found, each term once. *)
(* The term that the split command proposes for a hole: on "_" what the goal's type calls for, on
   a variable a match on it.  The command only proposes; it does not check the term. *)
let split (hole : int) (on : string) : string option =
  match command (Printf.sprintf "split %d := %s" hole on) with
  | Ok (_, _, r) when r.ok && String.trim r.reformatted <> "" -> Some (String.trim r.reformatted)
  | _ -> None

let collector () =
  let seen = Hashtbl.create 16 in
  let found = ref [] in
  let add kind term =
    if not (Hashtbl.mem seen term) then (
      Hashtbl.add seen term ();
      found := { kind; term } :: !found) in
  (add, fun () -> List.rev !found)

(* What the goal and the context of a hole suggest, without searching: each rule looks at the
   goal's type or at the context, proposes terms, and those that check against the goal are kept.
   This is a handful of attempts, so it can be asked for whenever a hole is looked at. *)
let suggest (hole : int) : suggestion list =
  let solves = would_solve hole in
  let split = split hole in
  let add, found = collector () in
  let vars = usable_variables hole in
  (* A function, record or codata type: its lambda, tuple or copattern match. *)
  Option.iter (fun term -> if solves term then add "intro" term) (split "_");
  (* An identity type: reflexivity of a side, which fits when the sides are equal by computation. *)
  List.iter
    (fun side ->
      let term = Printf.sprintf "refl (%s)" side in
      let term = if is_name side then "refl " ^ side else term in
      if solves term then add "refl" term)
    (goal_boundary hole);
  (* A datatype: its constructors. *)
  List.iter
    (fun (c, n) ->
      let term = applied c n in
      if solves term then add "constructor" term)
    (goal_constructors hole);
  (* A function of the context applied to holes fits only when the goal does not depend on what
     the holes are: Narya does not find them by unification.  When it does not fit, it is applied
     to up to three variables or fields of the context instead, each kept when the application so
     far has a type.  This stops after half a second. *)
  let synths = would_synth hole in
  let wrap a = if String.contains a ' ' then "(" ^ a ^ ")" else a in
  let deadline = Sys.time () +. 0.5 in
  let fields = fields () in
  let project = projections ~synths ~fields in
  let once = project vars in
  let atoms = vars @ once in
  let rec arguments tm k =
    if k = 0 then None
    else
      List.find_map
        (fun a ->
          let tm = tm ^ " " ^ wrap a in
          if Sys.time () > deadline || not (synths tm) then None
          else if solves tm then Some tm
          else arguments tm (k - 1))
        atoms in
  let offer kind x =
    match List.find_opt (fun n -> solves (applied x n)) [ 0; 1; 2; 3; 4 ] with
    | Some n -> add kind (applied x n)
    | None -> if synths (applied x 1) then Option.iter (add kind) (arguments x 3) in
  (* The context: a variable, alone or applied to as few holes as make it fit. *)
  List.iter (offer "context") vars;
  (* The fields of those variables, and the fields of these (the head of the tail of a stream),
     in the same way. *)
  List.iter (offer "field") (once @ project once);
  List.iter (add "recursive") (recursive_calls hole);
  List.iter (fun x -> Option.iter (add "match") (split x)) vars;
  found ()

(* Replace the first hole of a term, which has one, by another term. *)
let fill_first (term : string) (by : string) : string =
  if term = "?" then by
  else
    let i = String.index term '?' in
    let by = if String.contains by ' ' then "(" ^ by ^ ")" else by in
    String.sub term 0 i ^ by ^ String.sub term (i + 1) (String.length term - i - 1)

(* The constructors of the datatypes in scope, as they are written ("suc."), each with the
   datatypes that have one of that name. *)
let constructors () : (string * Constant.t list) list =
  let found = Hashtbl.create 16 in
  Parser.Scope.Trie.to_seq (Parser.Scope.get_visible ())
  |> Seq.iter (fun (_, ((data, _), ())) ->
      match data with
      | `Constant c -> (
          Reporter.try_with ~fatal:(fun _ -> ()) @@ fun () ->
          match Core.Global.find_const c with
          | Definition { tm = `Defined tm; _ } ->
              List.iter
                (function
                  | Constructor k ->
                      let k = k ^ "." in
                      let owners = Option.value ~default:[] (Hashtbl.find_opt found k) in
                      if not (List.exists (fun d -> Constant.Constant.compare c d = 0) owners) then
                        Hashtbl.replace found k (c :: owners)
                  | Field _ -> ())
                (members tm)
          | _ -> ())
      | `Notation _ -> ());
  List.sort (fun (a, _) (b, _) -> compare a b) (List.of_seq (Hashtbl.to_seq found))

(* The constants in scope, each with what its type says of it (see [key]), and whether it is a
   record or a codatatype's element as far as that tells: something that may have fields. *)
let typed_constants () : (string * (int * key)) list =
  Parser.Scope.Trie.to_seq (Parser.Scope.get_visible ())
  |> Seq.filter_map (fun (path, ((data, _), ())) ->
      match data with
      | `Constant c ->
          Reporter.try_with ~fatal:(fun _ -> None) @@ fun () ->
          let (Definition { ty; _ }) = Core.Global.find_const c in
          Some (String.concat "." path, result_key 0 ty)
      | `Notation _ -> None)
  |> List.of_seq
  |> List.sort_uniq (fun (a, _) (b, _) -> compare a b)

(* Whether a constant is a record type or a codatatype. *)
let has_fields (c : Constant.t) : bool =
  Reporter.try_with ~fatal:(fun _ -> false) @@ fun () ->
  match Global.find_const c with
  | Definition { tm = `Defined tm; _ } -> kind_of tm = "record"
  | _ -> false

(* The constants that Narya defines itself when the type theory is fixed, for its own use (those
   of its higher observational type theory, like isFibrant), under the names they have in scope.
   They are not offered. *)
let builtins () : string list =
  let theirs =
    List.concat_map
      (fun trie ->
        Parser.Scope.Trie.to_seq trie
        |> Seq.filter_map (fun (_, ((data, _), ())) ->
            match data with
            | `Constant c -> Some c
            | `Notation _ -> None)
        |> List.of_seq)
      (Option.to_list !theory_names) in
  Parser.Scope.Trie.to_seq (Parser.Scope.get_visible ())
  |> Seq.filter_map (fun (path, ((data, _), ())) ->
      match data with
      | `Constant c when List.exists (fun d -> Constant.Constant.compare c d = 0) theirs ->
          Some (String.concat "." path)
      | _ -> None)
  |> List.of_seq

(* The constants that have an open hole in their definitions: they fit wherever their types do,
   but stand for nothing yet. *)
let incomplete () : string list =
  Reporter.try_with ~fatal:(fun _ -> []) @@ fun () ->
  Bwd.Bwd.to_list (Global.all_holes ())
  |> List.concat_map (fun (Global.Found_hole { beingdefined; _ }) ->
      List.map
        (fun (c, ()) -> String.concat "." (Parser.Scope.name_of c))
        (Constant.Map.bindings beingdefined))
  |> List.sort_uniq compare

(* The names in a term. *)
let words (term : string) : string list =
  String.split_on_char ' ' (String.map (fun c -> if c = '(' || c = ')' then ' ' else c) term)
  |> List.filter (fun w -> w <> "")

(* A search for terms that solve a hole, built from the variables of its context and the
   constants and constructors in scope, and their fields, in the way of Lean's exact? and apply?:
   choose candidates, check each against the goal, and go into what is left open, backtracking.

   A head (a variable or a constant) applied to as few holes as make it fit is a "partial"
   suggestion.  A "complete" suggestion is the first term without holes found for a head.  It is
   built from the left: the first hole of a term that fits is filled by a head alone, or by a head
   applied to holes, and if the result still fits, the search goes on with its holes.

   The search is directed by types.  Every candidate is checked by Narya, but most are never
   candidates: a constant is tried for a goal only if the head of its result type could be the
   head of the goal (see [key], [goal] and [fits]), and then applied to as many arguments as its
   type takes.  So for a goal Stream B only the constants that return a Stream, or a type that
   is not known before computing, are tried, and a constructor only for a goal in its datatype.
   The same holds for every hole of a term that fits: Narya gives the hole a goal of its own,
   which [solving] returns, and the hole is filled by what fits that goal.  Variables and fields
   are few, and are tried everywhere.

   Unlike Lean's metavariables, a hole in Narya is not found out by unification: "p ?" does not
   check against P 1 when p : (n : ℕ) → P n, although "p 1" does.  So when a head applied to
   holes does not fit, it is also tried applied to terms without holes: to one or two heads
   alone, or to one head applied to a head.  Those cannot be checked against the goal before they
   are complete, but Narya can say whether an application has a type at all, and only those that
   have one are completed.

   The search is repeated with more allowed each time, up to [depth], so that small terms are found
   first: at 0 holes are filled by heads alone, and every further level allows one more
   application inside another.  It stops after [budget] seconds of computation and returns what
   it found by then.  The constant being defined is offered applied to holes, a recursive call,
   but is not used otherwise: Narya does not check termination, so it would "solve" anything of
   its own type.

   Complete terms are listed with those that use a variable of the context first, then the
   shorter ones; those that use a constant whose definition has an open hole come last. *)
let search ?(budget = 3.0) ?(depth = 2) (hole : int) : suggestion list =
  let tried = Hashtbl.create 256 in
  let solving term =
    match Hashtbl.find_opt tried term with
    | Some goals -> goals
    | None ->
        let goals = solving hole term in
        Hashtbl.add tried term goals;
        goals in
  let solves term = solving term <> None in
  let deadline = ref (Sys.time () +. budget) in
  let in_time () = Sys.time () < !deadline in
  let add, found = collector () in
  let vars = usable_variables hole in
  let bound_here = List.filter_map fst (hole_context hole) in
  let owners = hole_owners hole in
  let goal = hole_goal hole in
  let info = Hashtbl.create 64 in
  List.iter (fun (name, k) -> Hashtbl.replace info name k) (typed_constants ());
  (* A variable, a field or a constructor is not in the table: nothing is known of it. *)
  let key_of name = Option.value ~default:(0, Any) (Hashtbl.find_opt info name) in
  let builtins = builtins () in
  let all_constants =
    List.filter
      (fun name -> is_name name && (not (List.mem name bound_here)) && not (List.mem name builtins))
      (List.sort compare (List.of_seq (Hashtbl.to_seq_keys info))) in
  (* Whether a term has a type at all where the hole is.  A name that was defined after the hole
     is not in scope there, and an application that has no type cannot be part of a term that
     fits. *)
  let typed = Hashtbl.create 256 in
  let synths term =
    match Hashtbl.find_opt typed term with
    | Some ok -> ok
    | None ->
        let ok = would_synth hole term in
        Hashtbl.add typed term ok;
        ok in
  let usable = List.filter (fun c -> not (List.mem c owners)) all_constants in
  (* The fields of the variables, twice over as in [suggest], and of the constants that are in a
     record type or a codatatype, or may be. *)
  let fields = fields () in
  let project bases = projections ~synths:(fun term -> in_time () && synths term) ~fields bases in
  let var_fields =
    let once = project vars in
    once @ project once in
  let const_fields =
    project
      (List.filter
         (fun c ->
           match key_of c with
           | _, Any -> synths c
           | 0, Rigid d -> has_fields d && synths c
           | _ -> false)
         usable) in
  let locals = vars @ var_fields in
  (* A constructor has no type of its own: it can only be checked. *)
  let constructors = constructors () in
  let is_constructor c = List.mem_assoc c constructors in
  let constructors_for (g : goal) =
    List.filter_map
      (fun (c, types) ->
        match g with
        | Unknown -> Some c
        | Head h when List.exists (fun d -> Constant.Constant.compare h d = 0) types -> Some c
        | _ -> None)
      constructors in
  (* What may fill a hole with that goal on its own, and what may when applied to something. *)
  let memo f =
    let table = Hashtbl.create 8 in
    fun g ->
      match Hashtbl.find_opt table g with
      | Some l -> l
      | None ->
          let l = f g in
          Hashtbl.add table g l;
          l in
  let constants_for ~applied g =
    List.filter (fun c -> fits ~applied g (key_of c) && synths c) usable in
  let fillers_for =
    memo (fun g -> locals @ constants_for ~applied:false g @ const_fields @ constructors_for g)
  in
  let heads_for =
    memo (fun g -> locals @ constants_for ~applied:true g @ const_fields @ constructors_for g) in
  let first f l = List.find_map (fun x -> if in_time () then f x else None) l in
  let wrap by = if String.contains by ' ' then "(" ^ by ^ ")" else by in
  (* Whether [f] can be applied to [n] arguments at all: most names are not functions, and are
     then not tried as such. *)
  let applies f n = is_constructor f || synths (applied f n) in
  (* Whether [f] can be applied to [a], as far as can be told before the term is complete. *)
  let takes f a =
    applies f 1 && (is_constructor f || is_constructor a || synths (f ^ " " ^ wrap a)) in
  (* How many arguments to try [head] with for a goal: as many as its type takes, when the head
     of its result is known to be that of the goal; otherwise as few as make it fit. *)
  let counts (g : goal) head : int list =
    match (g, Hashtbl.find_opt info head) with
    | (Head _ | Sort), Some (arity, (Rigid _ | Universe)) ->
        if arity >= 1 && arity <= 6 then [ arity ] else []
    | _ -> List.filter (applies head) [ 1; 2; 3; 4 ] in
  let goal_of_first = function
    | g :: _ -> g
    | [] -> Unknown in
  (* A way to fill all the holes of [term], which fits as it is, and whose holes have [goals]. *)
  let rec fill (level : int) (term : string) (goals : goal list) : string option =
    if not (String.contains term '?') then Some term
    else
      let g = goal_of_first goals in
      match first (fun by -> continue level (fill_first term by)) (fillers_for g) with
      | Some term -> Some term
      | None when level > 0 -> first (apply (level - 1) term g) (heads_for g)
      | None -> None
  (* Go on with [term] if it fits. *)
  and continue level term =
    match solving term with
    | Some goals -> fill level term goals
    | None -> None
  (* A way to fill all the holes of [term], the first of them, whose goal is [g], by [head]
     applied to something. *)
  and apply (level : int) (term : string) (g : goal) (head : string) : string option =
    let put args = fill_first term (String.concat " " (head :: args)) in
    match first (fun n -> continue level (put (List.init n (fun _ -> "?")))) (counts g head) with
    | Some term -> Some term
    | None when not (applies head 1) -> None
    | None -> (
        (* Holes did not do: arguments without holes, one or two heads alone, then one head
           applied to another. *)
        let fillers = fillers_for Unknown in
        let firsts = List.filter (takes head) fillers in
        match first (fun a -> continue level (put [ a ])) firsts with
        | Some term -> Some term
        | None when level > 0 -> (
            match
              if not (applies head 2) then None
              else first (fun a -> first (fun b -> continue level (put [ a; b ])) fillers) firsts
            with
            | Some term -> Some term
            | None ->
                first
                  (fun inner ->
                    first
                      (fun a ->
                        let arg = inner ^ " " ^ a in
                        if takes inner a && takes head arg then continue level (put [ wrap arg ])
                        else None)
                      fillers)
                  fillers)
        | None -> None) in
  (* The heads for the goal of the hole itself; the constant being defined among them, for a
     recursive call with holes. *)
  let fitting ~applied c = fits ~applied goal (key_of c) in
  let heads =
    locals
    @ List.filter
        (fun c -> (fitting ~applied:false c || fitting ~applied:true c) && synths c)
        all_constants
    @ const_fields in
  (* A match on a variable of the context, or on two, with every branch filled.  In a branch the types are not what they are at the hole (after a match on
     e : eq X x c, something in F x is in F c), so nothing is ruled out by what has a type at
     the hole: every candidate is checked in its branch.  The candidates are what the context
     has: a variable, a field, a constructor of the branch's goal, or one of them applied to up
     to three others; and when none of these does, a definition applied to them. *)
  let matching () =
    let replace_first term by =
      let i = String.index term '?' in
      String.sub term 0 i ^ by ^ String.sub term (i + 1) (String.length term - i - 1) in
    (* Whether [tm] has a type in the branch of the first hole of [term]. *)
    let typed_there term tm =
      solves (replace_first term (Printf.sprintf "let narya_lsp_search ≔ %s in ?" tm)) in
    (* The variables that the patterns of a match bind: the names before each ↦ that are not
         constructors. *)
    let bound term =
      let rec go acc pattern = function
        | [] -> acc
        | ("[" | "|") :: rest -> go acc true rest
        | "↦" :: rest -> go acc false rest
        | w :: rest ->
            let name = pattern && is_name w && not (List.mem w acc) in
            go (if name then w :: acc else acc) pattern rest in
      List.rev (go [] false (words term)) in
    let functions = List.filter (fun h -> applies h 1) locals in
    (* [tm] applied to [k] more of [atoms], so that [put] takes it: an argument is kept when the
       application has a type in the branch so far. *)
    let rec arguments term put atoms tm k =
      first
        (fun a ->
          let tm = tm ^ " " ^ wrap a in
          if k = 1 then put tm
          else if typed_there term tm then arguments term put atoms tm (k - 1)
          else None)
        atoms in
    let rec fill_branches ~lemmas term =
      if not (String.contains term '?') then Some term
      else
        match solving term with
        | None -> None
        | Some goals ->
            let g = goal_of_first goals in
            let atoms = bound term @ locals in
            let put tm =
              let term = replace_first term tm in
              if solves term then fill_branches ~lemmas term else None in
            let alone = first put (constructors_for g @ atoms) in
            if alone <> None then alone
            else if lemmas then
              (* A definition whose result may be the branch's goal, applied to what the context
                 has, and to its functions applied once: a type like F x is often an argument. *)
              let atoms =
                atoms
                @ List.concat_map
                    (fun f ->
                      List.filter_map
                        (fun a ->
                          let fa = f ^ " " ^ wrap a in
                          if in_time () && typed_there term fa then Some fa else None)
                        atoms)
                    functions in
              first
                (fun c -> first (fun n -> arguments term put atoms c n) (counts g c))
                (constants_for ~applied:true g)
            else
              first
                (fun h ->
                  first
                    (fun a ->
                      let ha = h ^ " " ^ wrap a in
                      match put ha with
                      | Some term -> Some term
                      | None when applies h 2 && typed_there term ha ->
                          first
                            (fun b ->
                              let hab = ha ^ " " ^ wrap b in
                              match put hab with
                              | Some term -> Some term
                              | None when applies h 3 && typed_there term hab ->
                                  first (fun c -> put (hab ^ " " ^ wrap c)) atoms
                              | None -> None)
                            atoms
                      | None -> None)
                    atoms)
                functions in
    let splits = List.filter_map (fun x -> Option.map (fun t -> (x, t)) (split hole x)) vars in
    let singles = List.map snd splits in
    (* A match inside each branch of another: on a variable that comes later in the context,
         as it would be written. *)
    let rec pairs = function
      | [] -> []
      | (_, inner) :: outer ->
          List.map (fun (_, tx) -> String.concat inner (String.split_on_char '?' tx)) outer
          @ pairs outer in
    let filled ~lemmas =
      List.filter_map (fun term -> if in_time () then fill_branches ~lemmas term else None) in
    (* Two matches only when one does not do, and definitions only when the context does not. *)
    match filled ~lemmas:false singles with
    | [] -> (
        match filled ~lemmas:false (pairs splits) with
        | [] -> filled ~lemmas:true singles
        | found -> found)
    | found -> found in
  let complete = Hashtbl.create 16 in
  (* A function of the context applied to up to three variables or fields of it, as the
     suggestions have it: found here first, before the definitions in scope are gone through. *)
  (let until = Sys.time () +. 0.5 in
   let rec arguments tm k =
     if k = 0 then None
     else
       List.find_map
         (fun a ->
           let tm = tm ^ " " ^ wrap a in
           if Sys.time () > until || not (synths tm) then None
           else if solves tm then Some tm
           else arguments tm (k - 1))
         locals in
   List.iter
     (fun h ->
       if (not (solves h)) && applies h 1 then Option.iter (Hashtbl.add complete h) (arguments h 3))
     locals);
  (* When nothing of the context fits as it is, the matches are tried before anything else.  They
     have a time of their own, as long again as the search has; and when one is found, the rest
     of the search goes on for a second at most. *)
  let matched =
    if Hashtbl.length complete > 0 || List.exists solves (constructors_for goal @ locals) then []
    else
      let started = Sys.time () in
      deadline := started +. budget;
      let matched = matching () in
      deadline := Sys.time () +. if matched = [] then budget else Float.min budget 1.0;
      matched in
  for level = 0 to depth do
    List.iter
      (fun head ->
        if in_time () && (not (Hashtbl.mem complete head)) && not (List.mem head owners) then
          let alone =
            (* A variable that fits on its own is among the suggestions already, and so is a
               field of one. *)
            if List.mem head locals || not (fitting ~applied:false head) then None
            else continue level head in
          let found =
            if alone = None && fitting ~applied:true head then apply level "?" goal head else alone
          in
          Option.iter (Hashtbl.add complete head) found)
      heads
  done;
  let unfinished = incomplete () in
  let score term =
    let ws = words term in
    ( List.exists (fun w -> List.mem w unfinished) ws,
      not (List.exists (fun w -> List.mem w vars) ws),
      List.length ws ) in
  List.filter_map (Hashtbl.find_opt complete) heads
  |> List.stable_sort (fun a b -> compare (score a) (score b))
  |> List.iter (add "complete");
  List.iter (add "complete") matched;
  List.iter
    (fun head ->
      if fitting ~applied:true head then
        match List.find_opt (fun n -> solves (applied head n)) (counts goal head) with
        | Some n when in_time () || Hashtbl.mem tried (applied head n) ->
            add "partial" (applied head n)
        | _ -> ())
    heads;
  found ()

(* Keep a command that failed, as Narya does when it loads a file: there a command that fails
   leaves what it defines as failed, so that what depends on it fails without a message of its
   own, and the rest of the file is still checked.  In interactive mode a command that fails is
   undone instead, and every later use of its names is an error of its own.

   So the command, given as [text], is run once more the way a file is: as a source of its own,
   in the scope the processed commands left, and what it exports is added to that scope.  This
   is one interactive command, which succeeds whatever the source reports: time passes, and
   undoing it takes the failed definitions away again.  The instants before and after it are
   returned; they are the same if nothing could be kept. *)
let keep_failed (text : string) : string * string =
  let before = current_instant () in
  ignore
    ( capture_output @@ fun () ->
      collecting @@ fun () ->
      Origin.Origin.do_command @@ fun () ->
      let visible = Parser.Scope.get_visible () in
      let exported, _, _ =
        Top.Execute.execute_source ~holes_allowed:false ~block:`Interactive ~init_visible:visible
          (Origin.File.make (`Other "failed command"))
          (`String { title = None; content = text }) in
      (* A source exports what Narya defines for itself as well, which is in scope already:
         only what the command defined is new. *)
      let unchanged path data =
        match (Parser.Scope.Trie.find_singleton path visible, data) with
        | Some ((`Constant c, _), ()), `Constant d -> Constant.Constant.compare c d = 0
        | Some _, `Notation _ -> true
        | _ -> false in
      let defined =
        Parser.Scope.Trie.to_seq exported
        |> Seq.filter (fun (path, ((data, _), ())) -> not (unchanged path data))
        |> Parser.Scope.Trie.of_seq in
      Parser.Scope.include_subtree ([], defined) );
  let after = current_instant () in
  if after <> before then parsed := (text, before, after) :: !parsed;
  (before, after)

(* Parse and execute the next command of [doc] starting at byte [from].  All offsets in the result
   are absolute in [doc]. *)
let exec_at (doc : string) (from : int) : exec =
  let text = String.sub doc from (String.length doc - from) in
  let parse f =
    match collecting f with
    | Ok x, _ -> Ok x
    | Error d, _ -> Error (shift_diag from d) in
  (* A range from the parser, as absolute offsets. *)
  let offsets r = (from + Asai.Range.begin_offset r, from + Asai.Range.end_offset r) in
  let source : Asai.Range.source = `String { title = None; content = text } in
  match parse (fun () -> Parser.Command.Parse.start_parse source) with
  | Error d -> Parse_error { diag = d; start = from }
  | Ok (p, src) -> (
      (* Every parse starts with the Bof pseudo-command, whose range is empty and at the first
         token after the whitespace and comments before it: that is, where the next command
         starts.  So the start of the command is known before it is parsed, and can be reported
         even if parsing it fails. *)
      let start =
        match Parser.Command.Parse.final_located p with
        | Some r, _ -> fst (offsets r)
        | None, _ -> from in
      match
        parse (fun () ->
            (* This fixes the type theory before parsing the command, if it depends on it. *)
            Parser.Command.Parse.restart_parse ?before_theory:(Top.Execute.before_theory ()) p src)
      with
      | Error d -> Parse_error { diag = d; start }
      | Ok (p, _) -> (
          match Parser.Command.Parse.final_located p with
          | _, Parser.Command.Command.Eof -> Eof
          | None, _ -> failwith "exec: a command without a range"
          | Some r, cmd -> (
              match stray_token text p with
              | Some d -> Parse_error { diag = shift_diag from d; start }
              | None ->
                  let start, stop = offsets r in
                  let before = current_instant () in
                  let result = execute cmd in
                  let result =
                    {
                      result with
                      diags = List.map (shift_diag from) result.diags;
                      holes = List.map (fun (h, s, e) -> (h, s + from, e + from)) result.holes;
                    } in
                  let after = current_instant () in
                  if result.ok && after <> before then parsed := (text, before, after) :: !parsed;
                  Command { start; stop; before; after; result })))
