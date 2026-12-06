{` User-defined notations.  A notation is a mixfix pattern with a tightness (its precedence) and a
   definition; once defined, it is used both when parsing and when printing. `}

def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]

def plus (m n : ℕ) : ℕ ≔ match n [ zero. ↦ m | suc. n ↦ suc. (plus m n) ]

def times (m n : ℕ) : ℕ ≔ match n [
| zero. ↦ zero.
| suc. n ↦ plus (times m n) m]

{` Infix notations: "+" binds looser than "*", and both associate to the left. `}

notation(0) m "+" n ≔ plus m n

notation(1) m "*" n ≔ times m n

echo 2 + 3

echo 2 + 3 * 4

echo (2 + 3) * 4

{` Narya prints with the notations too: this normalizes to a numeral, but the type is shown as ℕ. `}

def seven : ℕ ≔ 3 + 2 * 2

echo seven

{` A prefix notation, and a notation that takes an argument on the right at tightness ω, so that
   it binds as tightly as function application. `}

def double (n : ℕ) : ℕ ≔ n + n

notation(2) "𝟚" n ≔ double n

echo 𝟚 3 + 1

{` An outfix notation has no tightness.  The meaning of a notation must be a constant or a
   constructor applied to exactly the variables of the pattern, and Narya then also uses the
   notation when printing. `}

def Pair (A B : Type) : Type ≔ data [ pair. (a : A) (b : B) ]

notation "⟨" a ";" b "⟩" ≔ pair. a b

def p : Pair ℕ ℕ ≔ ⟨ 1 ; 2 ⟩

def p' : Pair ℕ ℕ ≔ pair. 1 2

echo p'

def swap (x : Pair ℕ ℕ) : Pair ℕ ℕ ≔ match x [ ⟨ a ; b ⟩ ↦ ⟨ b ; a ⟩ ]

echo swap p

{` Declaring a second notation with the same pattern is allowed, but using it is ambiguous, so
   this last command fails. `}

notation(0) m "+" n ≔ times m n

echo 1 + 1
