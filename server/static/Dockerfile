# Builds the server as one statically linked executable, on Alpine, where the C library is musl:
# a static executable made with glibc still needs glibc's shared libraries at run time.  The
# result runs on any x86-64 Linux, without OCaml, Narya or gmp.  Use ../build-static.sh.

FROM ocaml/opam:alpine-ocaml-5.3 AS build
RUN sudo apk add --no-cache gmp-dev git

# Narya, at the commit named in ../narya-commit, installed as libraries in the opam switch.  The
# checkout keeps its .git, because Narya reads its own commit from it to tag compiled files.
ARG NARYA_COMMIT
RUN mkdir narya && cd narya && git init -q \
 && git fetch -q --depth 1 https://github.com/gwaithimirdain/narya.git "$NARYA_COMMIT" \
 && git checkout -q FETCH_HEAD
# Narya's dependencies, from the narya.opam that dune writes from its dune-project, and ours, in
# the versions that the server is developed against.
RUN opam install -y dune && cd narya && opam exec -- dune build narya.opam \
 && opam install -y lsp.1.23.1 yojson.3.0.0 asai.0.3.1 fmlib.0.6.2 fmlib_parse.0.6.2 pprint.20230830 zarith.1.14 \
 && opam install -y --deps-only ./narya.opam
RUN cd narya && opam exec -- dune build -p narya @install && opam exec -- dune install -p narya

# The static gmp library, which Alpine packages apart from gmp-dev: zarith needs it at link time.
RUN sudo apk add --no-cache gmp-static

COPY --chown=opam . server
RUN cd server && opam exec -- dune build --profile static bin/server.exe \
 && cp _build/default/bin/server.exe ../narya-lsp && chmod u+w ../narya-lsp && strip ../narya-lsp

# Only the executable, for `docker build --output`.
FROM scratch
COPY --from=build /home/opam/narya-lsp /narya-lsp
