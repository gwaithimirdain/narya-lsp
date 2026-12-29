(* The narya-lsp server.  With no arguments it is the coordinator, which speaks LSP with the editor
   over stdin/stdout (lib/coordinator.ml).  With --worker it is a worker: one Narya session for one
   file, which the coordinator starts and drives (lib/worker.ml). *)

open Narya_lsp

(* Narya runs its own executable, which is this one, to work out the fibrancy of a type theory that
   it has no precompiled one for.  Then this does that, and exits. *)
let () = Hott.child ()

let () =
  let worker = ref false in
  let cwd = ref None in
  let narya_args = ref [] in
  Arg.parse
    [
      ("--worker", Arg.Set worker, " Run as a worker (started by the coordinator)");
      ("--cwd", Arg.String (fun d -> cwd := Some d), "DIR Directory to run a worker in");
      ( "--",
        Arg.Rest_all (fun args -> narya_args := args),
        "OPTIONS Narya's options for a worker's type theory, such as -parametric" );
      (* Editors' LSP clients pass this to say how they will talk to the server. *)
      ("--stdio", Arg.Unit ignore, " Speak LSP over stdin/stdout (the default, and only, way)");
    ]
    (fun _ -> ())
    "server [--worker [--cwd DIR] [-- NARYA-OPTIONS]]";
  if !worker then Worker.run ~args:!narya_args ~cwd:!cwd else Coordinator.run ()
