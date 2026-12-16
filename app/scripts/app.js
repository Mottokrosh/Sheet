'use strict';

angular.module('sheetApp', [
	'ngCookies',
	'ngResource',
	'ngSanitize',
	'ngRoute',
	'ngTouch',
	'ngAnimate',
	'ngDialog',
	'chieffancypants.loadingBar',
	'angularFileUpload'
])
	.config(function ($routeProvider) {
		$routeProvider
			.when('/', {
				templateUrl: 'views/main.html',
				controller: 'MainCtrl'
			})
			.when('/sheet/:characterId?', {
				templateUrl: 'views/sheet.html',
				controller: 'SheetCtrl'
			})
			.when('/statblock/:characterId', {
				templateUrl: 'views/statblock.html',
				controller: 'StatBlockCtrl'
			})
			.when('/login', {
				templateUrl: 'views/login.html',
				controller: 'LoginCtrl'
			})
			.when('/sandbox', {
				templateUrl: 'views/sandbox.html',
				controller: 'SandboxCtrl'
			})
			.when('/upload', {
				templateUrl: 'views/upload.html',
				controller: 'UploadCtrl',
			})
			.otherwise({
				redirectTo: '/'
			});
	})
	.config(function ($httpProvider) {
		var inci = function ($q, $location, $rootScope) {
			return {
				'responseError': function (rejection) {
					var status = rejection.status;
					if (status === 401) {
						// not (or no longer) logged in
						$location.path('/login');
					} else if (status === 403) {
						$rootScope.errorMessage = 'You can only change characters that belong to the account you are logged in with.';
					} else if (status === 404) {
						$rootScope.errorMessage = 'That character could not be found.';
					} else {
						// server or network trouble: don't pretend the user was logged out
						$rootScope.errorMessage = 'Something went wrong talking to the server, so your last change may not have been saved. Please try again in a moment.';
					}
					return $q.reject(rejection);
				}
			};
		};

		inci.$inject = ['$q', '$location', '$rootScope'];

		$httpProvider.interceptors.push(inci);
	})
	.factory('user', function ($cookieStore) {
		return $cookieStore.get('sheetuser') || {};
	})
	.factory('googleIdentityClient', function () {
		const cid =
			'218170156589-45aa1e3r7dq3dnvf7hslg54vafktqct2.apps.googleusercontent.com';
		window.google.accounts.id.initialize({
			client_id: cid,
			callback: function (data) {
				// The server verifies the token once and starts a long-lived
				// session; it also sets the sheetuser cookie the app reads.
				fetch('/auth/google', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					credentials: 'same-origin',
					body: JSON.stringify({ credential: data.credential })
				}).then(function (response) {
					if (!response.ok) {
						throw new Error('Sign-in failed: ' + response.status);
					}
					location.href =
						location.hostname === 'localhost'
							? '/pathfinder_dev'
							: '/pathfinder';
				}).catch(function () {
					window.alert('Sorry, signing in did not work. Please try again in a moment.');
				});
			},
		});
		return {
			renderLoginButton: function (parent, config) {
				window.google.accounts.id.renderButton(parent, config);
			},
		};
	})
	.value('cache', {})
	.filter('range', function() {
		return function (input, total) {
			total = parseInt(total);
			for (var i = 0; i < total; i++) {
				input.push(i);
			}
			return input;
		};
	})
	.filter('ordinal', function () {
		return function (number) {
			var suffix = 'th';
			if (number === 1) {
				suffix = 'st';
			} else if (number === 2) {
				suffix = 'nd';
			}
			return number + suffix;
		};
	})
	.filter('expandGender', function () {
		return function (abbr) {
			var map = {
				'F': 'Female',
				'M': 'Male'
			};
			return map[abbr];
		};
	})
	.filter('expandSize', function () {
		return function (abbr) {
			var map = {
				'T': 'Tiny',
				'S': 'Small',
				'M': 'Medium',
				'L': 'Large',
				'H': 'Huge'
			};
			return map[abbr];
		};
	})
	.filter('orDash', function () {
		return function (value) {
			return value || '&mdash;';
		};
	})
	.filter('skillName', function () {
		return function (name) {
			return name.replace(/(\d)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
		};
	})
	.run(function ($rootScope, $location, user, cache, houseAd) {
		// Chosen once per page load so the footer and support strip agree,
		// and so the slot doesn't shuffle while someone edits a character.
		$rootScope.houseAd = houseAd.pick();

		// http://arthur.gonigberg.com/2013/06/29/angularjs-role-based-auth/
		var routesThatDontRequireAuth = ['/login', '/logout', '/statblock', '/sandbox'];

		// check if current location matches route
		var routeClean = function (route) {
			return _.find(routesThatDontRequireAuth,
				function (noAuthRoute) {
					return route.match(noAuthRoute);
				});
		};

		$rootScope.$on('$routeChangeStart', function () {
			if (!routeClean($location.url()) && !user.id) {
				cache.redirect = $location.url();
				// redirect to login
				$location.path('/login');
			}
		});

		$rootScope.$on('$routeChangeSuccess', function(ev, data) {
			$rootScope.errorMessage = '';
			if (data.$$route && data.$$route.controller) {
				$rootScope.controllerName = data.$$route.controller;
			}
		});
	});
