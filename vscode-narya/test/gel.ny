{` Parametricity, beside HOTT: the "option" command, which has to come before any other, adds
   a direction of parametricity p to the type theory, with rel for its reflexivity and Br for
   its bridge types, of arity 2.  The type theory is fixed from then on; after changing the
   command, use "Narya: Restart".
   Adapted from Narya's test/black/gel.t/gel.ny. `}

option parametric p (rel, Br) ≔ 2

{` With parametricity, Gel can be defined: a record type that is a bridge between types. `}

def Gel (A B : Type) (R : A → B → Type) : Br Type A B ≔ sig (
  a .ungel : R a.0 a.1 )

axiom A : Type

axiom B : Type

axiom R : A → B → Type

axiom a : A

axiom b : B

axiom r : R a b

{` A tuple inhabits it, and its field gives the witness back. `}

def g : Gel A B R a b ≔ (ungel ≔ r)

echo g .ungel

{` Its eta-rule: any element is the tuple of its field. `}

axiom M : Gel A B R a b

def eta : Br (Gel A B R a b) M (ungel ≔ M .ungel) ≔ rel M

{` A hole in a Gel type splits into a tuple, like any record. `}

def g' : Gel A B R a b ≔ ?
