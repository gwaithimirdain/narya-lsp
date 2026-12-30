(* Narya's command-line options for a file: the type theory it is written in, and how Narya
   displays terms.  ProofGeneral gets them from the "narya-prog-args" file variable on the first
   line of a file, and so do we (see coordinator.ml).

   Narya defines these options in its executable (bin/narya.ml), not in its libraries, so this
   follows that part of it, as of Narya 1875d0ec (the commit in ../narya-commit).  The options
   are set through the same functions of Narya's Top as there, and the mode theories come from
   Narya's own list (Modal.Theories), so a new mode theory needs nothing here; a new option does.

   The options for the type theory are deprecated in Narya: a file now says what its type theory
   is with an "option" command at its start.  They are still taken, and Narya warns of them as it
   does for its own executable.  They only give the type theory when the file has no "option"
   command, and have to agree with it when it has one.  Narya checks them when the type theory is
   fixed, before the first command that depends on it; what can be checked from the options
   alone is checked here, so that the file is refused before anything is processed.

   The options that say what the narya executable is to do are not taken: which files to load and
   whether to reformat them, the interactive modes, -version, and those Narya keeps for its own
   tests. *)

(* The options that select a mode theory: for each mode theory of Narya, the option named after
   it and those named after its other names. *)
let mode_theories : (string * Modal.Theories.name) list =
  List.concat_map
    (fun (e : Modal.Theories.entry) ->
      if e.name = Modal.Theories.trivial then []
      else
        ("-" ^ e.flag, e.name)
        :: List.map (fun alias -> ("-" ^ String.concat "-" alias, e.name)) e.aliases)
    Modal.Theories.all

(* The options that set a flag and nothing else. *)
let flags : (string * bool ref * bool) list =
  [
    ("-hide-implicits", Top.show_implicits, false);
    ("-show-implicits", Top.show_implicits, true);
    ("-hide-unique-keys", Top.show_unique_keys, false);
    ("-show-unique-keys", Top.show_unique_keys, true);
    ("-show-notations", Top.show_notations, true);
    ("-hide-notations", Top.show_notations, false);
    ("-hide-modes", Top.show_modes, false);
    ("-show-modes", Top.show_modes, true);
    ("-unicode", Top.unicode, true);
    ("-ascii", Top.unicode, false);
    (* Deprecated: HOTT is the default.  Narya warns, and so it does here, on stderr. *)
    ("-hott", Top.hott_deprecated, true);
    ("-source-only", Top.source_only, true);
    (* Always set here (see Session.setup). *)
    ("-no-write-compiled", Top.no_write_compiled, true);
    (* Without effect here: what Narya reports is collected whether or not it would print it. *)
    ("-verbose", Top.verbose, true);
    ("-v", Top.verbose, true);
  ]

(* What Narya reports when it is given [f] to run, as text, if it fails. *)
let reported (f : unit -> unit) : (unit, string) Result.t =
  let text (d : Core.Reporter.Code.t Asai.Diagnostic.t) =
    String.concat " " (String.split_on_char '\n' (Format.asprintf "%t" d.explanation.value)) in
  Core.Reporter.run ~emit:ignore ~mortal:ignore
    ~fatal:(fun _ d -> Error (text d))
    (fun () -> Ok (f ()))

(* Set Narya's flags from the options.  Narya fixes the type theory later, from these and from
   the "option" command of the file (see Session.setup). *)
let configure (args : string list) : (unit, string) Result.t =
  let theory = ref None in
  let deprecated name = Top.note_deprecated_flag name in
  let select name t rest go =
    match !theory with
    | Some other -> Error (Printf.sprintf "%s and %s both select a mode theory" other name)
    | None ->
        theory := Some name;
        deprecated name;
        Top.set_theory t;
        go rest in
  let rec go = function
    | [] -> Ok ()
    (* ProofGeneral's own mode of interaction; ours replaces it. *)
    | "-proofgeneral" :: rest -> go rest
    | "-arity" :: n :: rest -> (
        match int_of_string_opt n with
        | Some n ->
            deprecated "-arity";
            Top.set_arity n;
            go rest
        | None -> Error ("invalid arity: " ^ n))
    | "-direction" :: names :: rest -> (
        deprecated "-direction";
        match Top.set_refls names with
        | () -> go rest
        | exception Failure msg -> Error msg)
    | "-internal" :: rest ->
        deprecated "-internal";
        Top.set_internal true;
        go rest
    | "-external" :: rest ->
        deprecated "-external";
        Top.set_internal false;
        go rest
    | "-parametric" :: rest ->
        deprecated "-parametric";
        Top.set_parametric ();
        go rest
    | "-display-size" :: n :: rest -> (
        match (n, int_of_string_opt n) with
        | ("∞" | "infinity"), _ ->
            Top.display_size := None;
            go rest
        | _, Some size when size > 0 ->
            Top.display_size := Some size;
            go rest
        | _ -> Error ("invalid display size: " ^ n))
    | "-variables" :: str :: rest ->
        Top.variables := Some str;
        go rest
    | ("-discreteness" | "-deprecated-discreteness") :: _ ->
        Error "-discreteness has been removed; use discrete modalities instead"
    | "-dtt" :: rest ->
        (* An abbreviation for -parametric -arity 1 -direction d -external -discrete-tconn. *)
        Top.set_parametric ();
        Top.set_arity 1;
        Top.set_refls "d";
        Top.set_internal false;
        select "-dtt" [ "discrete"; "tconn" ] rest go
    | "-modes" :: str :: rest ->
        deprecated "-modes";
        Top.set_names (fun (o : Core.Options.t) xs -> { o with modes = xs }) str;
        go rest
    | "-modalities" :: str :: rest ->
        deprecated "-modalities";
        Top.set_names (fun (o : Core.Options.t) xs -> { o with modalities = xs }) str;
        go rest
    | "-modalcells" :: str :: rest ->
        deprecated "-modalcells";
        Top.set_names (fun (o : Core.Options.t) xs -> { o with modalcells = xs }) str;
        go rest
    | [
        (( "-arity"
         | "-direction"
         | "-display-size"
         | "-variables"
         | "-modes"
         | "-modalities"
         | "-modalcells" ) as option);
      ] -> Error (option ^ " needs an argument")
    | option :: rest -> (
        match
          ( List.find_opt (fun (name, _, _) -> name = option) flags,
            List.assoc_opt option mode_theories )
        with
        | Some (_, flag, value), _ ->
            flag := value;
            go rest
        | None, Some t -> select option t rest go
        | None, None ->
            Error (Printf.sprintf "the Narya option %s is not supported by narya-lsp" option)) in
  match go args with
  | Error msg -> Error msg
  | Ok () -> (
      (* Narya makes one direction of parametricity out of -parametric, -arity, -direction,
         -internal and -external as it starts (Top.run_top), and stops with a message on stderr
         if they do not go together.  The same is done here first, for the message. *)
      match reported Top.cmdline_direction with
      | Error msg -> Error msg
      | Ok () -> (
          (* The direction is added to the options now: Narya is not to add it again. *)
          Top.parametric_flag := false;
          Top.arity_flag := None;
          Top.direction_flag := None;
          Top.internal_flag := None;
          match Option.map Core.Options.complete !Top.cmdline_options with
          | None -> Ok ()
          | Some options -> (
              match Core.Options.validate options with
              | Ok () -> Ok ()
              | Error msgs -> Error (String.concat "; " msgs))))
