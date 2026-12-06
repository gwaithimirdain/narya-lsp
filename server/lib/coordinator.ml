(* The coordinator: the process that speaks LSP with the editor, over stdin/stdout.  It keeps the
   text of the open documents, starts one worker process (worker.ml) for each file that is being
   processed, passes the editor's requests on to the right worker, and converts the worker's byte
   offsets to LSP positions.  It never runs Narya itself.

   Besides document synchronization and textDocument/publishDiagnostics, the interaction is
   stepwise, ProofGeneral style, through custom requests, as in VsCoq.  The editor keeps track of
   which commands are processed; the worker holds Narya's state for them.  Every request names its
   document as [textDocument: {uri}].

   - narya/exec {textDocument: {uri, version?}, from: Position, keep?}: parse and execute the next
     command at or after [from].  Fails with ContentModified if [version] is given and is not the
     version the server has.  The result is one of
       {eof: true}
       {eof: false, parseError: Diag, start: Position, goals}
       {eof: false, range: Range, ok, instantBefore, instantAfter, diagnostics, output,
        holes: [{number, range}], parenthesized, reformatted, goals}
     When the command fails, its errors are also published as diagnostics of the document, until
     the next request about the document or the next change to it.  With [keep], a command that fails is kept
     as failed instead (see Session.keep_failed): [instantAfter] is then a new instant although
     [ok] is false, the commands after it can be processed, and those that only fail because
     they use what it defines report nothing.  Its errors are then not published: the client
     has them, and shows them for as long as the command stays processed.
   - narya/command {textDocument, text}: run a complete command such as solve, split, echo or
     synth.  The result is as for a command above, without [range]; its diagnostics have no
     ranges, since they would refer to [text], and its holes are [{number, start, end}], offsets in
     UTF-16 code units from the start of the solving term.
   - narya/undoTo {textDocument, instant}: undo back to an instant; {instant, goals}.
   - narya/goals {textDocument}: the goals of all open holes; {goals}.
   - narya/definition {textDocument, name}: where the name was defined, in the scope after the
     commands processed so far: {member, places}.  For a constant or notation [member] is null and
     there is at most one place.  For a constructor ("suc.") or a field (".fst") [member] is
     {kind, name}, and the places are where the types that have it were defined: Narya does not
     record where the constructor itself is, so the client looks for it from there on.  A place is
     {uri, range} in an imported file, or {instantBefore, instantAfter} for a command of the
     document (the client knows where its commands are now).  Local variables are not known here.
   - narya/typeOf {textDocument, name}: the type of the constant with that name, as synth prints
     it: {type}, a string or null.
   - narya/symbols {textDocument}: the constants in scope after the commands processed so far,
     with their kinds: {symbols: {name: kind}}, a kind being "data", "record", "function" or
     "axiom".
   - narya/suggest {textDocument, hole}: terms that would solve the hole with that number, read
     off its goal and context and each tried against the goal: {suggestions: [{kind, term}]}, a
     kind being "intro", "refl", "constructor", "context", "field", "recursive" or "match".  The new holes of a term
     are written "?".
   - narya/search {textDocument, hole, budget?}: the same, from a search through the constants in
     scope, which takes up to budget seconds of computation (3 if it is not given): a kind is "complete" (a term without holes) or "partial".
   - narya/restart {textDocument}: stop the document's worker, also when it is busy.  The next
     request starts a new one, with nothing processed.

   A Diag is {severity, code, message, range: Range | null, hole: string | null, file: string |
   null, related?: {range, message}}.  [file] is the file the message is about when that is one the
   command was importing, not the document.

   The server sends narya/workerExited {uri, code} when a worker stops on its own; whatever was
   processed in that document is lost.

   A worker is started with Narya's command-line options for the type theory of its file.  As in
   ProofGeneral, a file names them on its first line, in a comment:
     {` -*- narya-prog-args: ("-proofgeneral" "-parametric" "-direction" "p,rel,Br") -*- `}
   Otherwise they come from the "parametric" setting current at that time: the [parametric] field
   of the initialization options, or of the "narya" section in workspace/didChangeConfiguration.
   Either way they are read when the worker starts, so a change needs narya/restart.

   Concurrency: one thread reads the editor's messages and one reads each worker's replies; they
   only put events in a queue.  The main thread takes the events one at a time, so nothing below
   needs a lock, and it never waits for a worker: it sends each worker one request at a time and
   queues the rest, so a worker that is busy, or stuck, holds up only its own document. *)

open Yojson.Safe.Util
module Json = Yojson.Safe

(* ---- events ---- *)

type event =
  | Client of Jsonrpc.Packet.t
  | Client_closed
  | Worker_line of int * string
  | Worker_exit of int * int option

let events : event Queue.t = Queue.create ()
let events_mutex = Mutex.create ()
let events_nonempty = Condition.create ()

let push (e : event) =
  Mutex.protect events_mutex (fun () ->
      Queue.push e events;
      Condition.signal events_nonempty)

let next_event () : event =
  Mutex.protect events_mutex (fun () ->
      while Queue.is_empty events do
        Condition.wait events_nonempty events_mutex
      done;
      Queue.pop events)

(* ---- talking to the editor ---- *)

module Io =
  Lsp.Io.Make
    (struct
      type 'a t = 'a

      let return x = x
      let raise = raise

      module O = struct
        let ( let+ ) x f = f x
        let ( let* ) x f = f x
      end
    end)
    (struct
      type input = in_channel
      type output = out_channel

      let read_line = In_channel.input_line
      let read_exactly ic n = In_channel.really_input_string ic n

      let write oc strings =
        List.iter (output_string oc) strings;
        flush oc
    end)

let send (packet : Jsonrpc.Packet.t) = Io.write stdout packet

let notify method_ (params : (string * Json.t) list) =
  send (Notification (Jsonrpc.Notification.create ~method_ ~params:(`Assoc params) ()))

let log (message : string) =
  notify "window/logMessage" [ ("type", `Int 3); ("message", `String message) ]

let reply (id : Jsonrpc.Id.t) (result : Json.t) = send (Response (Jsonrpc.Response.ok id result))

let reply_error (id : Jsonrpc.Id.t) code message =
  send (Response (Jsonrpc.Response.error id (Jsonrpc.Response.Error.make ~code ~message ())))

(* ---- workers ---- *)

(* A request that a worker has not answered yet: what to send, and what to do with the answer. *)
type request = { message : (string * Json.t) list; continue : (Json.t, string) result -> unit }

type worker = {
  id : int;
  pid : int;
  input : out_channel;
  (* The request the worker is working on, if any, and those waiting for it to finish. *)
  mutable current : request option;
  waiting : request Queue.t;
  (* The version of the document whose text the worker holds. *)
  mutable sent_version : int option;
}

type doc = {
  uri : Lsp.Uri.t;
  mutable text : Lsp.Text_document.t;
  mutable worker : worker option;
  (* Whether we have published diagnostics for it that have not been cleared. *)
  mutable has_diagnostics : bool;
}

let docs : (string, doc) Hashtbl.t = Hashtbl.create 8
let parametric = ref false
let next_worker_id = ref 0

(* The value of the "narya-prog-args" file variable, if the first line of the text sets it: the
   double-quoted strings after it, up to the end of the line. *)
let prog_args (text : string) : string list option =
  let line = List.hd (String.split_on_char '\n' text) in
  let key = "narya-prog-args:" in
  let rec find i =
    if i + String.length key > String.length line then None
    else if String.sub line i (String.length key) = key then Some (i + String.length key)
    else find (i + 1) in
  let rec strings i acc =
    match String.index_from_opt line i '"' with
    | None -> List.rev acc
    | Some a -> (
        match String.index_from_opt line (a + 1) '"' with
        | None -> List.rev acc
        | Some b -> strings (b + 1) (String.sub line (a + 1) (b - a - 1) :: acc)) in
  Option.map (fun i -> strings i []) (find 0)

(* Read the worker's replies, then wait for it to exit. *)
let watch_worker id pid (output : in_channel) =
  let rec lines () =
    match In_channel.input_line output with
    | Some line ->
        push (Worker_line (id, line));
        lines ()
    | None | (exception Sys_error _) -> () in
  lines ();
  close_in_noerr output;
  let code =
    match Unix.waitpid [] pid with
    | _, WEXITED code -> Some code
    | _, (WSIGNALED _ | WSTOPPED _) -> None
    | exception Unix.Unix_error _ -> None in
  push (Worker_exit (id, code))

let start_worker (doc : doc) : worker =
  let exe = Sys.executable_name in
  let cwd =
    match Lsp.Uri.to_path doc.uri with
    | path when Filename.is_relative path -> []
    | path -> [ "--cwd"; Filename.dirname path ]
    | exception _ -> [] in
  let narya_args =
    match prog_args (Lsp.Text_document.text doc.text) with
    | Some args -> args
    | None -> if !parametric then [ "-parametric" ] else [] in
  let args = [ exe; "--worker" ] @ cwd @ ("--" :: narya_args) in
  (* Close-on-exec, so that a worker doesn't inherit the pipes of the others: it would keep them
     open, and we would never see their end of file. *)
  let stdin_read, stdin_write = Unix.pipe ~cloexec:true () in
  let stdout_read, stdout_write = Unix.pipe ~cloexec:true () in
  let pid = Unix.create_process exe (Array.of_list args) stdin_read stdout_write Unix.stderr in
  Unix.close stdin_read;
  Unix.close stdout_write;
  incr next_worker_id;
  let id = !next_worker_id in
  ignore (Thread.create (fun () -> watch_worker id pid (Unix.in_channel_of_descr stdout_read)) ());
  {
    id;
    pid;
    input = Unix.out_channel_of_descr stdin_write;
    current = None;
    waiting = Queue.create ();
    sent_version = None;
  }

(* Give the worker its next request, if it is idle.  If the worker has died, writing fails; its
   exit is then reported by the thread watching it, and fails the request. *)
let pump (w : worker) =
  if w.current = None && not (Queue.is_empty w.waiting) then (
    let r = Queue.pop w.waiting in
    w.current <- Some r;
    try
      output_string w.input (Json.to_string (`Assoc r.message));
      output_char w.input '\n';
      flush w.input
    with Sys_error _ -> ())

let worker_of (doc : doc) : worker =
  match doc.worker with
  | Some w -> w
  | None ->
      let w = start_worker doc in
      doc.worker <- Some w;
      w

let ask (w : worker) method_ (params : (string * Json.t) list) continue =
  Queue.push
    {
      message = [ ("id", `Int 0); ("method", `String method_); ("params", `Assoc params) ];
      continue;
    }
    w.waiting;
  pump w

(* Stop a worker, failing what it had not answered. *)
let stop_worker (doc : doc) ~(reason : string) =
  match doc.worker with
  | None -> ()
  | Some w ->
      doc.worker <- None;
      (try Unix.kill w.pid Sys.sigkill with Unix.Unix_error _ -> ());
      close_out_noerr w.input;
      Option.iter (fun r -> r.continue (Error reason)) w.current;
      Queue.iter (fun r -> r.continue (Error reason)) w.waiting

let find_worker id : (doc * worker) option =
  Hashtbl.fold
    (fun _ doc found ->
      match doc.worker with
      | Some w when w.id = id -> Some (doc, w)
      | _ -> found)
    docs None

(* ---- diagnostics ---- *)

let publish (doc : doc) (diagnostics : Json.t list) =
  if diagnostics <> [] || doc.has_diagnostics then (
    doc.has_diagnostics <- diagnostics <> [];
    notify "textDocument/publishDiagnostics"
      [ ("uri", Lsp.Uri.yojson_of_t doc.uri); ("diagnostics", `List diagnostics) ])

let clear_diagnostics doc = publish doc []

(* ---- converting what a worker says ---- *)

let byte_range (json : Json.t) : (int * int) option =
  match json with
  | `List [ `Int s; `Int e ] -> Some (s, e)
  | _ -> None

(* A worker's diagnostic, with its ranges as LSP ranges in the text of [idx], or without them if
   there is no such text. *)
let diag (idx : Positions.index option) (d : Json.t) : Json.t =
  let range json =
    match (idx, byte_range json) with
    | Some idx, Some r -> Positions.range idx r
    | _ -> `Null in
  let related =
    match (idx, member "related" d) with
    | Some _, (`Assoc _ as rel) ->
        [
          ( "related",
            `Assoc [ ("range", range (member "range" rel)); ("message", member "message" rel) ] );
        ]
    | _ -> [] in
  `Assoc
    ([
       ("severity", member "severity" d);
       ("code", member "code" d);
       ("message", member "message" d);
       ("range", range (member "range" d));
       ("hole", member "hole" d);
       ("file", member "file" d);
     ]
    @ related)

(* The goals of the open holes.  Their ranges are not positions in the current document. *)
let goals (r : Json.t) : Json.t = `List (List.map (diag None) (to_list (member "goals" r)))

(* What is common to the results of exec and command. *)
let command_fields (r : Json.t) : (string * Json.t) list =
  [
    ("ok", member "ok" r);
    ("instantBefore", member "instant_before" r);
    ("instantAfter", member "instant_after" r);
    ("output", member "output" r);
    ("parenthesized", member "parenthesized" r);
    ("reformatted", member "reformatted" r);
    ("goals", goals r);
  ]

(* An LSP diagnostic for an error of a command, shown at [fallback] if it has no range of its own. *)
let lsp_diagnostic (doc : doc) (idx : Positions.index) ~(fallback : int * int) (d : Json.t) : Json.t
    =
  let severity = if member "severity" d = `String "warning" then 2 else 1 in
  let range = Option.value ~default:fallback (byte_range (member "range" d)) in
  let code =
    match member "code" d with
    | `String "" | `Null -> []
    | code -> [ ("code", code) ] in
  let related =
    match member "related" d with
    | `Assoc _ as rel -> (
        match byte_range (member "range" rel) with
        | Some r ->
            [
              ( "relatedInformation",
                `List
                  [
                    `Assoc
                      [
                        ( "location",
                          `Assoc
                            [
                              ("uri", Lsp.Uri.yojson_of_t doc.uri); ("range", Positions.range idx r);
                            ] );
                        ("message", member "message" rel);
                      ];
                  ] );
            ]
        | None -> [])
    | _ -> [] in
  `Assoc
    ([
       ("range", Positions.range idx range);
       ("severity", `Int severity);
       ("source", `String "narya");
       ("message", member "message" d);
     ]
    @ code
    @ related)

let is_error (d : Json.t) =
  match member "severity" d with
  | `String ("error" | "bug") -> true
  | _ -> false

(* The result of narya/exec, from the worker's; [idx] is the text the worker executed from.  Also
   publishes the errors of a command that failed. *)
let exec_result ~(keep : bool) (doc : doc) (idx : Positions.index) (r : Json.t) : Json.t =
  if member "eof" r = `Bool true then `Assoc [ ("eof", `Bool true) ]
  else
    match member "parse_error" r with
    | `Assoc _ as d ->
        let start = to_int (member "start" r) in
        publish doc [ lsp_diagnostic doc idx ~fallback:(start, start) d ];
        `Assoc
          [
            ("eof", `Bool false);
            ("parseError", diag (Some idx) d);
            ("start", Positions.position idx start);
            ("goals", goals r);
          ]
    | _ ->
        let range = Option.get (byte_range (member "range" r)) in
        let diagnostics = to_list (member "diagnostics" r) in
        if member "ok" r <> `Bool true && not keep then
          publish doc
            (List.map (lsp_diagnostic doc idx ~fallback:range) (List.filter is_error diagnostics));
        let hole h =
          match h with
          | `List [ number; `Int s; `Int e ] ->
              `Assoc [ ("number", number); ("range", Positions.range idx (s, e)) ]
          | _ -> `Null in
        `Assoc
          ([
             ("eof", `Bool false);
             ("range", Positions.range idx range);
             ("diagnostics", `List (List.map (diag (Some idx)) diagnostics));
             ("holes", `List (List.map hole (to_list (member "holes" r))));
           ]
          @ command_fields r)

(* The result of narya/command, from the worker's.  The worker gives the new holes of a solve as
   byte offsets from the start of the solving term, which is at [term_offset] in the command. *)
let command_result (text : string) (r : Json.t) : Json.t =
  let offset = to_int (member "term_offset" r) in
  let units b = Positions.utf16_length text offset (offset + b) in
  let hole h =
    match h with
    | `List [ number; `Int s; `Int e ] ->
        `Assoc [ ("number", number); ("start", `Int (units s)); ("end", `Int (units e)) ]
    | _ -> `Null in
  `Assoc
    ([
       ("diagnostics", `List (List.map (diag None) (to_list (member "diagnostics" r))));
       ("holes", `List (List.map hole (to_list (member "holes" r))));
     ]
    @ command_fields r)

(* ---- requests ---- *)

exception Invalid_params of string

let doc_of (params : Json.t) : doc =
  match member "uri" (member "textDocument" params) with
  | `String uri -> (
      (* The documents are kept under the URI as Lsp.Uri writes it, which is not always as the
         client wrote it: for a Windows path it writes file:///d%3A/... for file:///D:/... *)
      let key = Lsp.Uri.to_string (Lsp.Uri.t_of_yojson (`String uri)) in
      match Hashtbl.find_opt docs key with
      | Some doc -> doc
      | None -> raise (Invalid_params ("document is not open: " ^ uri)))
  | _ -> raise (Invalid_params "missing textDocument.uri")

(* Pass a request on to the document's worker, and answer it with the worker's result. *)
let forward ?(clear = true) id (doc : doc) method_ params (convert : Json.t -> Json.t) =
  if clear then clear_diagnostics doc;
  ask (worker_of doc) method_ params (function
    | Ok r -> (
        match convert r with
        | result -> reply id result
        | exception e -> reply_error id InternalError (Printexc.to_string e))
    | Error message -> reply_error id RequestFailed message)

let initialize_result : Json.t =
  `Assoc
    [
      ( "capabilities",
        `Assoc
          [
            ("positionEncoding", `String "utf-16");
            (* Open and close notifications, and incremental changes. *)
            ("textDocumentSync", `Assoc [ ("openClose", `Bool true); ("change", `Int 2) ]);
          ] );
      ("serverInfo", `Assoc [ ("name", `String "narya-lsp") ]);
    ]

let set_parametric (settings : Json.t) =
  match settings with
  | `Assoc _ -> (
      match member "parametric" settings with
      | `Bool b -> parametric := b
      | _ -> ())
  | _ -> ()

let handle_request (req : Jsonrpc.Request.t) =
  let params =
    match req.params with
    | Some p -> (p :> Json.t)
    | None -> `Assoc [] in
  match req.method_ with
  | "initialize" ->
      set_parametric (member "initializationOptions" params);
      reply req.id initialize_result
  | "shutdown" ->
      Hashtbl.iter (fun _ doc -> stop_worker doc ~reason:"The server is shutting down.") docs;
      reply req.id `Null
  | "narya/exec" ->
      let doc = doc_of params in
      let version = Lsp.Text_document.version doc.text in
      (match member "version" (member "textDocument" params) with
      | `Int v when v <> version ->
          raise
            (Jsonrpc.Response.Error.E
               (Jsonrpc.Response.Error.make ~code:ContentModified
                  ~message:"the document has changed since the request was made" ()))
      | _ -> ());
      let text = Lsp.Text_document.text doc.text in
      let from =
        Lsp.Text_document.absolute_position doc.text
          (Lsp.Types.Position.t_of_yojson (member "from" params)) in
      let w = worker_of doc in
      let text_param =
        if w.sent_version = Some version then []
        else (
          w.sent_version <- Some version;
          [ ("text", `String text) ]) in
      let idx = Positions.index text in
      let keep = member "keep" params = `Bool true in
      forward req.id doc "exec"
        ([ ("from", `Int from); ("keep", `Bool keep) ] @ text_param)
        (exec_result ~keep doc idx)
  | "narya/command" ->
      let doc = doc_of params in
      let text = to_string (member "text" params) in
      forward req.id doc "command" [ ("text", `String text) ] (command_result text)
  | "narya/undoTo" ->
      let doc = doc_of params in
      forward req.id doc "undo_to"
        [ ("instant", member "instant" params) ]
        (fun r -> `Assoc [ ("instant", member "instant" r); ("goals", goals r) ])
  | "narya/goals" ->
      let doc = doc_of params in
      forward req.id doc "goals" [] (fun r -> `Assoc [ ("goals", goals r) ])
  | "narya/definition" ->
      let doc = doc_of params in
      (* Only a question: the errors of the last command stay. *)
      forward ~clear:false req.id doc "definition"
        [ ("name", member "name" params) ]
        (fun r ->
          let place p =
            match (member "file" p, byte_range (member "range" p)) with
            | `String file, Some range ->
                (* The range is in bytes, so the file is needed to say it in lines and characters. *)
                let idx = Positions.index (In_channel.with_open_bin file In_channel.input_all) in
                `Assoc
                  [
                    ("uri", Lsp.Uri.yojson_of_t (Lsp.Uri.of_path file));
                    ("range", Positions.range idx range);
                  ]
            | _ ->
                `Assoc
                  [
                    ("instantBefore", member "instant_before" p);
                    ("instantAfter", member "instant_after" p);
                  ] in
          `Assoc
            [
              ("member", member "member" r);
              ("places", `List (List.map place (to_list (member "places" r))));
            ])
  | "narya/typeOf" ->
      let doc = doc_of params in
      forward ~clear:false req.id doc "type_of" [ ("name", member "name" params) ] Fun.id
  | "narya/symbols" ->
      let doc = doc_of params in
      forward ~clear:false req.id doc "symbols" [] Fun.id
  | ("narya/suggest" | "narya/search") as which ->
      let doc = doc_of params in
      let name = if which = "narya/search" then "search" else "suggest" in
      forward ~clear:false req.id doc name
        [ ("hole", member "hole" params); ("budget", member "budget" params) ]
        Fun.id
  | "narya/restart" ->
      let doc = doc_of params in
      clear_diagnostics doc;
      stop_worker doc ~reason:"The Narya session of this document was restarted.";
      reply req.id `Null
  | m -> reply_error req.id MethodNotFound ("unknown method: " ^ m)

let handle_notification (n : Jsonrpc.Notification.t) =
  match Lsp.Client_notification.of_jsonrpc n with
  | Ok (TextDocumentDidOpen p) ->
      let uri = Lsp.Uri.to_string p.textDocument.uri in
      Option.iter (stop_worker ~reason:"The document was opened again.") (Hashtbl.find_opt docs uri);
      Hashtbl.replace docs uri
        {
          uri = p.textDocument.uri;
          text = Lsp.Text_document.make ~position_encoding:`UTF16 p;
          worker = None;
          has_diagnostics = false;
        }
  | Ok (TextDocumentDidChange p) -> (
      match Hashtbl.find_opt docs (Lsp.Uri.to_string p.textDocument.uri) with
      | Some doc ->
          doc.text <-
            Lsp.Text_document.apply_content_changes ~version:p.textDocument.version doc.text
              p.contentChanges;
          clear_diagnostics doc
      | None -> ())
  | Ok (TextDocumentDidClose p) -> (
      let uri = Lsp.Uri.to_string p.textDocument.uri in
      match Hashtbl.find_opt docs uri with
      | Some doc ->
          clear_diagnostics doc;
          stop_worker doc ~reason:"The document was closed.";
          Hashtbl.remove docs uri
      | None -> ())
  | Ok (ChangeConfiguration p) -> (
      match p.settings with
      | `Assoc _ as settings -> set_parametric (member "narya" settings)
      | _ -> ())
  | Ok Exit ->
      Hashtbl.iter (fun _ doc -> stop_worker doc ~reason:"The server is exiting.") docs;
      exit 0
  | Ok _ | Error _ -> ()

let handle_worker_line id line =
  match find_worker id with
  | None -> ()
  | Some (_, w) -> (
      match w.current with
      | None -> log ("unexpected output from a worker: " ^ line)
      | Some r ->
          w.current <- None;
          (match Json.from_string line with
          | json -> (
              match member "error" json with
              | `String message -> r.continue (Error message)
              | _ -> r.continue (Ok (member "result" json)))
          | exception _ ->
              r.continue (Error ("the worker sent something that is not JSON: " ^ line)));
          pump w)

let handle_worker_exit id code =
  match find_worker id with
  | None -> ()
  | Some (doc, _) ->
      clear_diagnostics doc;
      stop_worker doc
        ~reason:
          (match code with
          | Some code -> Printf.sprintf "The Narya worker exited with code %d." code
          | None -> "The Narya worker was killed.");
      notify "narya/workerExited"
        [
          ("uri", Lsp.Uri.yojson_of_t doc.uri);
          ( "code",
            match code with
            | Some code -> `Int code
            | None -> `Null );
        ]

let read_client () =
  let rec loop () =
    match Io.read stdin with
    | Some packet ->
        push (Client packet);
        loop ()
    | None | (exception _) -> push Client_closed in
  loop ()

let run () =
  set_binary_mode_in stdin true;
  set_binary_mode_out stdout true;
  (* A worker that has died must not kill us when we write to it.  Windows has no such signal:
     there the write just fails. *)
  if not Sys.win32 then Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  ignore (Thread.create read_client ());
  let rec loop () =
    (match next_event () with
    | Client (Request req) -> (
        try handle_request req with
        | Jsonrpc.Response.Error.E e -> send (Response (Jsonrpc.Response.error req.id e))
        | Invalid_params message -> reply_error req.id InvalidParams message
        | e -> reply_error req.id InternalError (Printexc.to_string e))
    | Client (Notification n) -> (
        try handle_notification n with
        | Stdlib.Exit as e -> raise e
        | e -> log ("error in " ^ n.method_ ^ ": " ^ Printexc.to_string e))
    | Client (Response _ | Batch_response _ | Batch_call _) -> ()
    | Client_closed ->
        Hashtbl.iter (fun _ doc -> stop_worker doc ~reason:"The editor went away.") docs;
        exit 0
    | Worker_line (id, line) -> handle_worker_line id line
    | Worker_exit (id, code) -> handle_worker_exit id code);
    loop () in
  loop ()
