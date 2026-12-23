// Standings made by hand: a person's from chosen permissions, which no role of today can hold one by
// one, and Restro's team's, which always holds all of its own. For the tests that ask every action
// made through the web app's wrapper: only a test may import this (dependency-cruiser:
// `access-testing-only-from-tests`), because it makes access out of nothing.
export { standingOfPerson, standingOfRestro } from './standing'
