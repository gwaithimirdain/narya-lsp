{` Working with holes.  Process this file with Ctrl+C Ctrl+N (or the whole file with Ctrl+C
   Ctrl+B).  Every ? becomes an editable ¿ʔ region, and the panel on the right lists the goals.
   Then, with the cursor inside a hole:

   - Ctrl+C Ctrl+Y splits it: on the goal if the hole is empty, or on the term written in it.
     The hole is solved with the proposed term, which has new holes.
   - Ctrl+C Ctrl+Space solves it with the term written in it.  The term may contain new holes.
   - Ctrl+C ; and Ctrl+C : normalize or synthesize the term written in it, in the hole's context.
   - Ctrl+C Ctrl+J and Ctrl+C Ctrl+K jump to the next and previous hole.

   Adapted from Narya's test/black/holes.t/split.ny. `}

def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]

{` Split on m, then on n, then fill in the four cases. `}

def plus (m n : ℕ) : ℕ ≔ ?

{` The empty type: splitting on y closes the goal with an empty match. `}

def ⊥ : Type ≔ data []

def foo (x : ℕ) (y : ⊥) : Type ≔ ?

{` Splitting on an identification of natural numbers. `}

def bar (x : ℕ) (y0 y1 : ℕ) (y2 : Id ℕ y0 y1) : Type ≔ ?

{` A goal of function type splits into a lambda. `}

def f : (a : ℕ) (b : ℕ) → Type ≔ ?

axiom g : ℕ → ℕ

def ge : Id ((x : ℕ) → ℕ) g g ≔ ?

{` A goal in a record type splits into a tuple, one hole per field. `}

def ℕ×ℕ : Type ≔ sig ( fst : ℕ, snd : ℕ )

def nn : ℕ×ℕ ≔ ?

axiom mm : ℕ×ℕ

def mme : Id ℕ×ℕ mm mm ≔ ?

{` A goal in a codata type splits into a copattern match. `}

def Sℕ : Type ≔ codata [ s .head : ℕ | s .tail : Sℕ ]

def sn : Sℕ ≔ ?

axiom sm : Sℕ

def sme : Id Sℕ sm sm ≔ ?

{` An identity type whose sides compute to the same thing: the panel suggests refl of a side. `}

def g0 : Id ℕ (g 0) (g 0) ≔ ?

{` A search (Ctrl+C Ctrl+A, or the lightbulb on the hole) looks through the constants in scope:
   here it finds h (p 1). `}

axiom P : ℕ → Type

axiom p : (n : ℕ) → P n

axiom h : P 1 → ⊥

def absurd (k : ℕ) : ⊥ ≔ ?
