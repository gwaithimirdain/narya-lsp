{` Matching on several things at once, and on patterns inside patterns.
   Adapted from Narya's test/black/match.t/multi.ny. `}

def bool : Type ≔ data [ true. | false. ]

def ℕ : Type ≔ data [ zero. | suc. (_ : ℕ) ]

{` A match on two variables. `}

def bool.and (x y : bool) : bool ≔ match x, y [
| true., true. ↦ true.
| true., false. ↦ false.
| false., true. ↦ false.
| false., false. ↦ false.]

echo bool.and true. true.

echo bool.and false. true.

def plus (m n : ℕ) : ℕ ≔ match n [ zero. ↦ m | suc. n ↦ suc. (plus m n) ]

notation(5) x "+" y ≔ plus x y

{` A deep pattern: suc. (suc. n). `}

def fib (n : ℕ) : ℕ ≔ match n [
| zero. ↦ 1
| suc. zero. ↦ 1
| suc. (suc. n) ↦ fib n + fib (suc. n)]

echo fib 6

echo fib 7

{` A match can produce a type, here a datatype in each branch. `}

def even (n : ℕ) : Type ≔ match n [
| zero. ↦ data [
  | even_zero. ]
| suc. zero. ↦ data []
| suc. (suc. n) ↦ data [
  | even_plus2. (_ : even n) ]]

def even4 : even 4 ≔ even_plus2. (even_plus2. even_zero.)

{` A match that forgets a case: an error. `}

def pred (n : ℕ) : ℕ ≔ match n [ suc. n ↦ n ]

{` Holes in the branches of a deep match: each has its own context. `}

def half (n : ℕ) : ℕ ≔ match n [
| zero. ↦ ?
| suc. zero. ↦ ?
| suc. (suc. n) ↦ ?]
