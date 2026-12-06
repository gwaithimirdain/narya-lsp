(* Narya's command-line options for a file: the type theory it is written in, and how Narya
   displays terms.  ProofGeneral gets them from the "narya-prog-args" file variable on the first
   line of a file, and so do we (see coordinator.ml).

   Narya defines these options in its executable (bin/narya.ml), not in its libraries, so this is a
   copy of that part of it, as of Narya 2e084472 (the commit in ../narya-commit): the flags, which
   mode theory each selects, and the checks on their combinations.  It goes stale when Narya adds
   a mode theory or an option.

   The options that say what the narya executable is to do are not taken: which files to load and
   whether to reformat them, the interactive modes, -version, and those Narya keeps for its own
   tests. *)

type mode_theory = {
  install : string list -> string list -> string list -> unit;
  (* Whether it needs -parametric. *)
  parametric : bool;
  (* Whether it allows -external: not at all, with -arity 1, or always. *)
  external_ok : [ `None | `One | `Any ];
  (* Whether it needs -arity 1. *)
  arity_one : bool;
}

let dtt =
  {
    install = Modal.Tconn.install (module Modal.Tconn.Discrete);
    parametric = true;
    external_ok = `One;
    arity_one = true;
  }

let mode_theories : (string * mode_theory) list =
  [
    ( "-coreflector",
      {
        install = Modal.Coreflector.install (module Modal.Coreflector.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-crisp",
      {
        install = Modal.Coreflector.install (module Modal.Coreflector.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-coreflector",
      {
        install = Modal.Coreflector.install (module Modal.Coreflector.Discrete);
        parametric = true;
        external_ok = `One;
        arity_one = false;
      } );
    ( "-comonad",
      {
        install = Modal.Comonad.install (module Modal.Comonad.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-comonad",
      {
        install = Modal.Comonad.install (module Modal.Comonad.Discrete);
        parametric = true;
        external_ok = `Any;
        arity_one = false;
      } );
    ( "-monad",
      {
        install = Modal.Monad_theory.install;
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-reflector",
      {
        install = Modal.Reflector.install;
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-spatial",
      {
        install = Modal.Spatial.install (module Modal.Spatial.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-spatial",
      {
        install = Modal.Spatial.install (module Modal.Spatial.Discrete);
        parametric = true;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-functor",
      {
        install = Modal.Functor.install (module Modal.Functor.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-transparent-functor",
      {
        install = Modal.Functor.install (module Modal.Functor.Transparent);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-functor",
      {
        install = Modal.Functor.install (module Modal.Functor.Discrete);
        parametric = true;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-composable-functors",
      {
        install = Modal.Composable_functors.install;
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-transformation",
      {
        install = Modal.Transformation.install;
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-composable-transformations",
      {
        install = Modal.Composable_transformations.install;
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-interchange",
      {
        install = Modal.Interchange.install;
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-adjunction",
      {
        install = Modal.Adjunction.install (module Modal.Adjunction.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-adjunction",
      {
        install = Modal.Adjunction.install (module Modal.Adjunction.Discrete);
        parametric = true;
        external_ok = `Any;
        arity_one = false;
      } );
    ( "-coreflection",
      {
        install = Modal.Coreflection.install (module Modal.Coreflection.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-coreflection",
      {
        install = Modal.Coreflection.install (module Modal.Coreflection.Discrete);
        parametric = true;
        external_ok = `One;
        arity_one = false;
      } );
    ( "-guarded",
      {
        install = Modal.Guarded.install;
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-local",
      {
        install = Modal.Local.install (module Modal.Local.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-local",
      {
        install = Modal.Local.install (module Modal.Local.Discrete);
        parametric = true;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-inconsistent-local",
      {
        install = Modal.Local.install (module Modal.Local.Inconsistent);
        parametric = true;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-tconn",
      {
        install = Modal.Tconn.install (module Modal.Tconn.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-tconn",
      {
        install = Modal.Tconn.install (module Modal.Tconn.Discrete);
        parametric = true;
        external_ok = `One;
        arity_one = true;
      } );
    ( "-cospatial",
      {
        install = Modal.Cospatial.install (module Modal.Cospatial.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-cospatial",
      {
        install = Modal.Cospatial.install (module Modal.Cospatial.Discrete);
        parametric = true;
        external_ok = `One;
        arity_one = true;
      } );
    ( "-ambiflector",
      {
        install = Modal.Ambiflector.install (module Modal.Ambiflector.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-ambiflector",
      {
        install = Modal.Ambiflector.install (module Modal.Ambiflector.Discrete);
        parametric = true;
        external_ok = `None;
        arity_one = true;
      } );
    ( "-ambiflection",
      {
        install = Modal.Ambiflection.install (module Modal.Ambiflection.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-ambiflection",
      {
        install = Modal.Ambiflection.install (module Modal.Ambiflection.Discrete);
        parametric = true;
        external_ok = `None;
        arity_one = true;
      } );
    ( "-gwpt",
      {
        install = Modal.Gwpt.install (module Modal.Gwpt.Ordinary);
        parametric = false;
        external_ok = `None;
        arity_one = false;
      } );
    ( "-discrete-gwpt",
      {
        install = Modal.Gwpt.install (module Modal.Gwpt.Discrete);
        parametric = true;
        external_ok = `Any;
        arity_one = false;
      } );
  ]

let names str = List.filter (fun x -> x <> "") (String.split_on_char ',' str)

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
    ("-parametric", Top.hott, false);
    (* Deprecated: HOTT is the default.  Narya warns, and so it does here, on stderr. *)
    ("-hott", Top.hott_deprecated, true);
    ("-internal", Top.internal, true);
    ("-external", Top.internal, false);
    ("-source-only", Top.source_only, true);
    (* Always set here (see Session.setup). *)
    ("-no-write-compiled", Top.no_write_compiled, true);
    (* Without effect here: what Narya reports is collected whether or not it would print it. *)
    ("-verbose", Top.verbose, true);
    ("-v", Top.verbose, true);
  ]

(* Set Narya's flags from the options, and return how to install the mode theory. *)
let configure (args : string list) : (unit -> unit, string) Result.t =
  let theory = ref None in
  let modes = ref [] and modalities = ref [] and modalcells = ref [] in
  let select name t rest go =
    match !theory with
    | Some (other, _) -> Error (Printf.sprintf "%s and %s both select a mode theory" other name)
    | None ->
        theory := Some (name, t);
        go rest in
  let rec go = function
    | [] -> Ok ()
    (* ProofGeneral's own mode of interaction; ours replaces it. *)
    | "-proofgeneral" :: rest -> go rest
    | "-arity" :: n :: rest -> (
        match int_of_string_opt n with
        | Some n ->
            Top.arity := n;
            go rest
        | None -> Error ("invalid arity: " ^ n))
    | "-direction" :: names :: rest -> (
        match Top.set_refls names with
        | () -> go rest
        | exception Failure msg -> Error msg)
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
        Top.hott := false;
        Top.arity := 1;
        Top.refl_char := 'd';
        Top.refl_names := [];
        Top.internal := false;
        select "-dtt" dtt rest go
    | "-modes" :: str :: rest ->
        modes := names str;
        go rest
    | "-modalities" :: str :: rest ->
        modalities := names str;
        go rest
    | "-modalcells" :: str :: rest ->
        modalcells := names str;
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
            Error (Printf.sprintf "the Narya option %s is not supported by narya-lsp" option))
  in
  match go args with
  | Error msg -> Error msg
  | Ok () -> (
      let name, t =
        match !theory with
        | Some (name, t) -> (name, Some t)
        | None -> ("", None) in
      let external_ok = Option.fold ~none:`None ~some:(fun t -> t.external_ok) t in
      match () with
      | () when !Top.hott && Option.fold ~none:false ~some:(fun t -> t.parametric) t ->
          Error (name ^ " requires -parametric")
      | () when (not !Top.internal) && !Top.hott -> Error "-external requires -parametric"
      | () when (not !Top.internal) && external_ok = `None ->
          Error "-external requires a compatible mode theory"
      | () when (not !Top.internal) && external_ok = `One && !Top.arity <> 1 ->
          Error (name ^ " and -external require -arity 1")
      | () when Option.fold ~none:false ~some:(fun t -> t.arity_one) t && !Top.arity <> 1 ->
          Error (name ^ " requires -arity 1")
      | () ->
          let install =
            match t with
            | Some t -> t.install
            | None -> Modal.Trivial.install in
          Ok (fun () -> install !modes !modalities !modalcells))
