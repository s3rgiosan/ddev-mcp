-- Needs MariaDB: the file uses BEGIN NOT ATOMIC.
-- Clean-up that ddev_import_db runs after every import, before the agent
-- can read the database. {prefix} becomes the table prefix of the dump.
-- Install as root, mode 644, in sanitizeDir. Add <project>.sql next to it
-- for tables that only some sites have: plugin tables, WooCommerce tables,
-- and the tables of the other sites of a multisite.
-- Any error stops the clean-up, and ddev_import_db then empties the database.
-- Each statement only uses core tables, so it runs on every WordPress site.

-- Posts that hold personal data: WooCommerce orders and refunds,
-- appointments, contact form entries, mail logs, login digests, Jetpack
-- feedback. Their child posts, meta, comments and terms go with them below.
CREATE TEMPORARY TABLE sanitize_posts (ID BIGINT UNSIGNED PRIMARY KEY)
SELECT ID FROM `{prefix}posts`
WHERE post_type IN ('shop_order', 'shop_order_refund', 'shop_order_placehold', 'shop_subscription',
	'wc_appointment', 'wc_booking', 'flamingo_contact', 'flamingo_inbound', 'postman_sent_mail',
	'llar_digest_day', 'feedback', 'wpforms_log', 'wp_log');
INSERT IGNORE INTO sanitize_posts
SELECT p.ID FROM `{prefix}posts` p JOIN sanitize_posts s ON p.post_parent = s.ID;
DELETE p FROM `{prefix}posts` p JOIN sanitize_posts s ON p.ID = s.ID;
DROP TEMPORARY TABLE sanitize_posts;

-- Meta, terms and comments of posts that no longer exist. Production can
-- keep the meta of deleted orders or entries.
DELETE pm FROM `{prefix}postmeta` pm
LEFT JOIN `{prefix}posts` p ON p.ID = pm.post_id
WHERE p.ID IS NULL;
DELETE tr FROM `{prefix}term_relationships` tr
LEFT JOIN `{prefix}posts` p ON p.ID = tr.object_id
LEFT JOIN `{prefix}term_taxonomy` tt ON tt.term_taxonomy_id = tr.term_taxonomy_id
WHERE p.ID IS NULL AND tt.taxonomy NOT IN ('link_category');

-- Comments: order notes, unapproved comments and spam go. Approved comments
-- are public on the site; they keep their name and text, without email or IP.
DELETE c FROM `{prefix}comments` c
LEFT JOIN `{prefix}posts` p ON p.ID = c.comment_post_ID
WHERE p.ID IS NULL
   OR c.comment_type IN ('order_note', 'webhook_delivery', 'action_log')
   OR c.comment_approved <> '1';
DELETE cm FROM `{prefix}commentmeta` cm
LEFT JOIN `{prefix}comments` c ON c.comment_ID = cm.comment_id
WHERE c.comment_ID IS NULL;
UPDATE `{prefix}comments`
SET comment_author_email = IF(comment_author_email = '', '', CONCAT('comment', comment_ID, '@example.invalid')),
    comment_author_IP = '127.0.0.1',
    comment_agent = '';

-- Customers and subscribers who wrote nothing are deleted with their meta.
CREATE TEMPORARY TABLE sanitize_users (ID BIGINT UNSIGNED PRIMARY KEY)
SELECT um.user_id AS ID FROM `{prefix}usermeta` um
WHERE um.meta_key = '{prefix}capabilities'
  AND um.meta_value REGEXP '^a:1:[{]s:[0-9]+:"(customer|subscriber)";b:1;[}]$'
  AND NOT EXISTS (SELECT 1 FROM `{prefix}posts` p WHERE p.post_author = um.user_id);
DELETE u FROM `{prefix}users` u JOIN sanitize_users s ON u.ID = s.ID;
DROP TEMPORARY TABLE sanitize_users;
DELETE um FROM `{prefix}usermeta` um
LEFT JOIN `{prefix}users` u ON u.ID = um.user_id
WHERE u.ID IS NULL;
UPDATE `{prefix}comments` c
LEFT JOIN `{prefix}users` u ON u.ID = c.user_id
SET c.user_id = 0
WHERE c.user_id <> 0 AND u.ID IS NULL;

-- Other users: no real login name, email or usable password, no sessions,
-- keys or pending changes. Display names stay: they are public as authors.
UPDATE `{prefix}users`
SET user_login = CONCAT('user', ID),
    user_email = CONCAT('user', ID, '@example.invalid'),
    user_pass = SHA2(CONCAT(RAND(), ID), 256),
    user_activation_key = '';
DELETE FROM `{prefix}usermeta`
WHERE meta_key IN ('session_tokens', '_application_passwords', '_new_email', 'community-events-location')
   OR meta_key REGEXP '^(billing|shipping)_|yoast_notifications$|^_wc_email_verified';

-- Site addresses, pending admin email changes, invitations, mail login.
UPDATE `{prefix}options` SET option_value = 'admin@example.invalid'
WHERE option_name IN ('admin_email', 'new_admin_email');
DELETE FROM `{prefix}options`
WHERE option_name IN ('adminhash', 'mailserver_login', 'mailserver_pass', 'auto_core_update_notified',
	'limit_login_logged', 'limit_login_lockouts', 'jetpack_private_options',
	'wpml_translation_services', 'wp_installer_settings')
   OR option_name LIKE 'new\_user\_%'
   OR option_name LIKE 'limit\_login\_retries%'
   OR option_name LIKE 'mwp\_%'
   OR option_name LIKE 'zmail\_%'
   OR option_name LIKE 'wc\_appointments\_gcal\_%'
   OR option_name LIKE '\_transient\_%'
   OR option_name LIKE '\_site\_transient\_%';

-- Comment moderation lists hold the addresses of spammers.
UPDATE `{prefix}options` SET option_value = ''
WHERE option_name IN ('disallowed_keys', 'blacklist_keys', 'moderation_keys');

-- Options whose names say they hold a credential: API keys, secrets,
-- tokens, licence keys, passwords, salts, SMTP settings, webhook URLs.
DELETE FROM `{prefix}options`
WHERE LOWER(option_name) REGEXP 'api_?key|secret|credential|private_?key|licen[cs]e_?key|access_?key|_token$|_token_|^token$|password|_pass$|_pwd$|smtp|webhook|^(auth|secure_auth|logged_in|nonce)_(key|salt)$';

-- Credentials inside serialized settings: a string field whose name says it
-- holds a credential becomes an empty string. The rest of the option stays,
-- so theme and plugin settings keep working.
UPDATE `{prefix}options`
SET option_value = REGEXP_REPLACE(option_value,
	'(?i)(s:[0-9]+:"[^"]*(?:api_?key|apikey|secret|token|password|passwd|_pass|_pwd|signature|licen[cs]e_?key|client_?id|access_?key|private_?key)[^"]*";)s:[0-9]+:"[^"]*";',
	'\\1s:0:"";')
WHERE option_value REGEXP '(?i)s:[0-9]+:"[^"]*(api_?key|apikey|secret|token|password|passwd|_pass|_pwd|signature|licen[cs]e_?key|client_?id|access_?key|private_?key)[^"]*";s:[1-9]';
UPDATE `{prefix}usermeta`
SET meta_value = REGEXP_REPLACE(meta_value,
	'(?i)(s:[0-9]+:"[^"]*(?:api_?key|apikey|secret|token|password|passwd|_pass|_pwd|signature|licen[cs]e_?key|client_?id|access_?key|private_?key)[^"]*";)s:[0-9]+:"[^"]*";',
	'\\1s:0:"";')
WHERE meta_value REGEXP '(?i)s:[0-9]+:"[^"]*(api_?key|apikey|secret|token|password|passwd|_pass|_pwd|signature|licen[cs]e_?key|client_?id|access_?key|private_?key)[^"]*";s:[1-9]';

-- Check: stop with an error when personal data or a credential is left in
-- the core tables.
DELIMITER //
BEGIN NOT ATOMIC
  IF (SELECT COUNT(*) FROM `{prefix}users` WHERE user_email NOT LIKE '%@example.invalid') > 0
     OR (SELECT COUNT(*) FROM `{prefix}comments` WHERE comment_author_email <> '' AND comment_author_email NOT LIKE '%@example.invalid') > 0
     OR (SELECT COUNT(*) FROM `{prefix}options` WHERE option_name IN ('admin_email', 'new_admin_email') AND option_value <> 'admin@example.invalid') > 0
     OR (SELECT COUNT(*) FROM `{prefix}posts` WHERE post_type IN ('shop_order', 'shop_order_refund', 'wc_appointment', 'flamingo_contact', 'flamingo_inbound', 'postman_sent_mail')) > 0
     OR (SELECT COUNT(*) FROM `{prefix}usermeta` WHERE meta_key = '{prefix}capabilities' AND meta_value REGEXP '"customer"') > 0
  THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'clean-up check failed: personal data is left';
  END IF;
  IF (SELECT COUNT(*) FROM `{prefix}options` WHERE option_value REGEXP '(?i)s:[0-9]+:"[^"]*(api_?key|apikey|secret|token|password|passwd|_pass|_pwd|signature|licen[cs]e_?key|client_?id|access_?key|private_?key)[^"]*";s:[1-9]') > 0
     OR (SELECT COUNT(*) FROM `{prefix}options` WHERE option_value REGEXP '-----BEGIN [A-Z ]*PRIVATE KEY') > 0
  THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'clean-up check failed: a credential is left in the options';
  END IF;
END //
DELIMITER ;
