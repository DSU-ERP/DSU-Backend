// Loaded before every test file (npm test): the suite exercises every student
// feature, so it runs with the full student portal. Placement-only behaviour is
// covered by test/student-scope.test.js, which switches the scope itself.
process.env.STUDENT_PORTAL_SCOPE ??= "full";
