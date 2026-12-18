import { DEFAULT_ADMIN_PASSWORD, config } from '../config.js';
import { hashPassword, verifyPassword } from '../utils/crypto.js';
import { cleanEnvValue } from './pgConnection.js';
import { createDatabase, withTransaction } from './database.js';

export const DEFAULT_QUESTIONS = [
  // 1. AWS Cloud Fundamentals
  {
    category: 'AWS Cloud Fundamentals',
    difficulty: 'beginner',
    mission_title: 'The Cloud Entrance Gate',
    clue_text: 'Clue #1: AWS partitions global infrastructure into geographically isolated Regions made up of multiple Availability Zones.',
    question_text: 'In AWS Global Infrastructure, what is an Availability Zone (AZ)?',
    option_a: 'One or more discrete data centers with redundant power, networking, and connectivity inside an AWS Region',
    option_b: 'A single edge cache server located inside a user ISP network',
    option_c: 'A billing boundary used exclusively to separate AWS Organizations accounts',
    option_d: 'A dedicated VPN tunnel connecting an on-premises server to S3',
    correct_option: 'A',
    explanation: 'Each AWS Region consists of multiple isolated, physically separated Availability Zones (AZs) built with redundant power and low-latency links for high availability.',
  },
  {
    category: 'AWS Cloud Fundamentals',
    difficulty: 'beginner',
    mission_title: 'Shared Responsibility Cipher',
    clue_text: 'Clue #1B: Security in the cloud is shared—AWS protects the underlying hardware while you secure your data and configurations.',
    question_text: 'Under the AWS Shared Responsibility Model, which task is always the customer’s responsibility?',
    option_a: 'Securing physical access and badge readers at AWS data centers',
    option_b: 'Patching the underlying virtualization hypervisor host hardware',
    option_c: 'Configuring IAM permissions, encryption settings, and customer data security',
    option_d: 'Replacing failed physical disk drives inside AWS storage racks',
    correct_option: 'C',
    explanation: 'AWS is responsible for security "of" the cloud (physical facilities, hardware, hypervisors), while customers are responsible for security "in" the cloud (data, IAM, OS/app configs).',
  },

  // 2. Amazon EC2
  {
    category: 'Amazon EC2',
    difficulty: 'beginner',
    mission_title: 'Compute Cavern Key',
    clue_text: 'Clue #2: Virtual servers launch from pre-configured machine templates and scale on demand.',
    question_text: 'What is an Amazon Machine Image (AMI) used for in Amazon EC2?',
    option_a: 'Encrypting all outbound HTTP traffic from an Application Load Balancer',
    option_b: 'Providing the template containing the OS, application server, and software needed to launch an EC2 instance',
    option_c: 'Monitoring CPU utilization metrics at 1-second intervals',
    option_d: 'Translating domain names into Elastic IP addresses',
    correct_option: 'B',
    explanation: 'An AMI is a master image template that contains the software configuration (operating system, application server, and applications) required to launch an EC2 instance.',
  },
  {
    category: 'Amazon EC2',
    difficulty: 'intermediate',
    mission_title: 'Elastic Pricing Scroll',
    clue_text: 'Clue #2B: Fault-tolerant batch jobs can tap into spare EC2 capacity for steep discounts.',
    question_text: 'Which Amazon EC2 purchasing option offers up to 90% discount off On-Demand prices for stateless, interruption-tolerant workloads?',
    option_a: 'Dedicated Hosts',
    option_b: 'On-Demand Capacity Reservations',
    option_c: 'EC2 Spot Instances',
    option_d: 'Standard Dedicated Instances',
    correct_option: 'C',
    explanation: 'EC2 Spot Instances let you take advantage of unused EC2 capacity at steep discounts, ideal for fault-tolerant, flexible, or stateless workloads.',
  },

  // 3. Amazon S3
  {
    category: 'Amazon S3',
    difficulty: 'beginner',
    mission_title: 'The Object Vault Seal',
    clue_text: 'Clue #3: Objects stored in S3 Standard are automatically replicated across multiple Availability Zones.',
    question_text: 'What durability level is Amazon S3 Standard designed to provide for stored objects over a given year?',
    option_a: '99.9% (three 9s)',
    option_b: '99.99% (four 9s)',
    option_c: '99.999999999% (eleven 9s)',
    option_d: '99.5% (two 9s)',
    correct_option: 'C',
    explanation: 'Amazon S3 Standard is designed for 99.999999999% (11 nines) of durability by redundantly storing objects across multiple facilities within a Region.',
  },
  {
    category: 'Amazon S3',
    difficulty: 'intermediate',
    mission_title: 'Archive Lifecycle Lock',
    clue_text: 'Clue #3B: Infrequently accessed compliance relics can transition automatically to cold vaults.',
    question_text: 'Which Amazon S3 feature automatically moves objects from S3 Standard to S3 Glacier Deep Archive after 180 days?',
    option_a: 'S3 Lifecycle Configuration rules',
    option_b: 'S3 Transfer Acceleration',
    option_c: 'S3 Multi-Part Upload',
    option_d: 'S3 Cross-Origin Resource Sharing (CORS)',
    correct_option: 'A',
    explanation: 'S3 Lifecycle rules let you define automated actions to transition objects to lower-cost storage classes or expire them after a set number of days.',
  },

  // 4. AWS Lambda
  {
    category: 'AWS Lambda',
    difficulty: 'beginner',
    mission_title: 'The Serverless Spark',
    clue_text: 'Clue #4: Functions awaken on events, run for milliseconds, and vanish without idle server bills.',
    question_text: 'How are you primarily billed when running code on AWS Lambda?',
    option_a: 'A fixed monthly charge per provisioned EC2 vCPU core',
    option_b: 'Based on the number of function requests and the compute execution duration (memory × time)',
    option_c: 'Per gigabyte of static HTML stored inside the function code zip',
    option_d: 'Only when an IAM role is attached to the function',
    correct_option: 'B',
    explanation: 'AWS Lambda charges based on the number of requests for your functions and the duration your code executes (measured in millisecond increments and allocated memory).',
  },
  {
    category: 'AWS Lambda',
    difficulty: 'intermediate',
    mission_title: 'Event Trigger Matrix',
    clue_text: 'Clue #4B: Uploading an artifact to a bucket can instantly invoke serverless processing.',
    question_text: 'What is the maximum execution timeout allowed for a single AWS Lambda function invocation?',
    option_a: '60 seconds (1 minute)',
    option_b: '300 seconds (5 minutes)',
    option_c: '900 seconds (15 minutes)',
    option_d: '3600 seconds (60 minutes)',
    correct_option: 'C',
    explanation: 'AWS Lambda supports a maximum execution timeout of 15 minutes (900 seconds) per invocation.',
  },

  // 5. AWS IAM
  {
    category: 'AWS IAM',
    difficulty: 'beginner',
    mission_title: 'The Identity Gatekeeper',
    clue_text: 'Clue #5: Temporary credentials beat hardcoded access keys every single time.',
    question_text: 'Why should an EC2 application use an IAM Role instead of storing IAM user access keys in code?',
    option_a: 'IAM Roles automatically provide temporary, rotated security credentials without embedding static secrets',
    option_b: 'IAM Roles bypass all AWS CloudTrail auditing logs',
    option_c: 'IAM Roles allow unauthenticated public users to SSH into the EC2 instance',
    option_d: 'IAM Roles convert private subnets into public internet gateways',
    correct_option: 'A',
    explanation: 'IAM Roles deliver temporary security credentials via the instance metadata service and rotate them automatically, eliminating static credentials in code.',
  },
  {
    category: 'AWS IAM',
    difficulty: 'intermediate',
    mission_title: 'Policy Evaluation Rune',
    clue_text: 'Clue #5B: When multiple policies collide, one explicit rule always wins.',
    question_text: 'In AWS IAM policy evaluation, what happens if one attached policy allows `s3:GetObject` and another policy has an explicit `Deny` for `s3:GetObject`?',
    option_a: 'The Allow overrides the Deny because it grants access',
    option_b: 'The most recently created policy takes precedence',
    option_c: 'The explicit Deny always overrides any Allow, blocking the action',
    option_d: 'IAM prompts the root user via MFA to pick one',
    correct_option: 'C',
    explanation: 'AWS IAM starts with an implicit deny, evaluates all applicable policies, and any explicit Deny always overrides every Allow.',
  },

  // 6. Amazon VPC
  {
    category: 'Amazon VPC',
    difficulty: 'beginner',
    mission_title: 'The Network Bastion',
    clue_text: 'Clue #6: Private subnets stay shielded from direct inbound internet traffic while reaching out through a gateway.',
    question_text: 'Which AWS component enables instances in a private subnet to initiate outbound internet connections (such as OS updates) while blocking unsolicited inbound internet traffic?',
    option_a: 'Internet Gateway (IGW)',
    option_b: 'NAT Gateway placed in a public subnet',
    option_c: 'VPC Peering Connection',
    option_d: 'AWS Direct Connect Virtual Interface',
    correct_option: 'B',
    explanation: 'A NAT Gateway in a public subnet allows instances in private subnets to connect outward to the internet while preventing external hosts from initiating connections inward.',
  },
  {
    category: 'Amazon VPC',
    difficulty: 'intermediate',
    mission_title: 'Stateful Firewall Seal',
    clue_text: 'Clue #6B: Virtual firewalls guard instances differently from subnet-level stateless ACLs.',
    question_text: 'How does an Amazon VPC Security Group differ from a Network ACL (NACL)?',
    option_a: 'Security Groups are stateful and evaluate only Allow rules; NACLs are stateless and support both Allow and Deny rules',
    option_b: 'Security Groups are stateless and apply at the subnet boundary; NACLs are stateful',
    option_c: 'Security Groups only filter DNS queries while NACLs filter SSH traffic',
    option_d: 'Security Groups require manual return-traffic rules for every outbound response',
    correct_option: 'A',
    explanation: 'Security Groups act as stateful firewalls at the instance/ENI level (return traffic is automatically allowed) with Allow rules only, whereas NACLs are stateless subnet-level filters supporting Allow and Deny rules.',
  },

  // 7. Amazon RDS
  {
    category: 'Amazon RDS',
    difficulty: 'beginner',
    mission_title: 'The Relational Archive',
    clue_text: 'Clue #7: Synchronous standby replicas keep relational data resilient across Availability Zones.',
    question_text: 'What is the primary purpose of enabling Multi-AZ deployment for an Amazon RDS database instance?',
    option_a: 'Sharding SQL tables across 10 different AWS Regions for write scaling',
    option_b: 'Providing high availability and automatic failover using a synchronous standby replica in another Availability Zone',
    option_c: 'Converting a relational MySQL database into a NoSQL key-value store',
    option_d: 'Caching read-only SQL queries inside browser localStorage',
    correct_option: 'B',
    explanation: 'Amazon RDS Multi-AZ maintains a synchronous standby replica in a different Availability Zone for high availability and automatic failover during outages or maintenance.',
  },
  {
    category: 'Amazon RDS',
    difficulty: 'intermediate',
    mission_title: 'Read Scaling Conduit',
    clue_text: 'Clue #7B: Heavy analytics dashboards can offload SELECT queries away from the primary writer.',
    question_text: 'Which Amazon RDS feature lets you scale out read-heavy workloads asynchronously without overloading the primary database instance?',
    option_a: 'RDS Read Replicas',
    option_b: 'RDS Parameter Groups',
    option_c: 'AWS Certificate Manager',
    option_d: 'Amazon S3 Object Lock',
    correct_option: 'A',
    explanation: 'RDS Read Replicas use asynchronous replication to offload read traffic (like reporting and analytics queries) from the primary DB instance.',
  },

  // 8. Amazon CloudFront
  {
    category: 'Amazon CloudFront',
    difficulty: 'beginner',
    mission_title: 'The Edge Beacon',
    clue_text: 'Clue #8: Content cached near users reduces latency across continents.',
    question_text: 'Where does Amazon CloudFront cache copies of static and dynamic content to deliver low-latency responses to global users?',
    option_a: 'Inside AWS IAM Identity Center directories',
    option_b: 'At globally distributed AWS Edge Locations',
    option_c: 'Directly inside Amazon RDS standby volumes',
    option_d: 'Only within the us-east-1 Availability Zones',
    correct_option: 'B',
    explanation: 'Amazon CloudFront is a global Content Delivery Network (CDN) that caches content at AWS Edge Locations worldwide to minimize latency.',
  },
  {
    category: 'Amazon CloudFront',
    difficulty: 'intermediate',
    mission_title: 'Origin Shield Key',
    clue_text: 'Clue #8B: Keep your S3 bucket completely private while letting CloudFront serve every asset.',
    question_text: 'How should you configure CloudFront and Amazon S3 so users can access files ONLY through CloudFront and not via direct S3 URLs?',
    option_a: 'Make the S3 bucket public and add a browser JavaScript redirect',
    option_b: 'Keep the S3 bucket private and grant CloudFront access using Origin Access Control (OAC) in the S3 bucket policy',
    option_c: 'Move all objects into an EC2 instance store volume',
    option_d: 'Disable HTTPS on the CloudFront distribution',
    correct_option: 'B',
    explanation: 'CloudFront Origin Access Control (OAC) lets you restrict an S3 bucket so only your specific CloudFront distribution can read objects from it.',
  },

  // 9. AWS Security
  {
    category: 'AWS Security',
    difficulty: 'beginner',
    mission_title: 'The Shield Chamber',
    clue_text: 'Clue #9: Every API call leaves a forensic footprint in the cloud audit ledger.',
    question_text: 'Which AWS service records API calls and account activity across your AWS account for governance, compliance, and security auditing?',
    option_a: 'AWS CloudTrail',
    option_b: 'AWS Glue',
    option_c: 'Amazon Route 53',
    option_d: 'AWS Elastic Beanstalk',
    correct_option: 'A',
    explanation: 'AWS CloudTrail logs AWS API calls and management events made via the Console, SDKs, CLI, and services, enabling security auditing and forensic analysis.',
  },
  {
    category: 'AWS Security',
    difficulty: 'intermediate',
    mission_title: 'Cryptographic Key Vault',
    clue_text: 'Clue #9B: Managed encryption keys enforce fine-grained access policies and automatic rotation.',
    question_text: 'Which AWS service helps you protect web applications from common exploits like SQL injection and cross-site scripting (XSS) at the edge?',
    option_a: 'AWS KMS (Key Management Service)',
    option_b: 'AWS WAF (Web Application Firewall)',
    option_c: 'Amazon Inspector',
    option_d: 'AWS Artifact',
    correct_option: 'B',
    explanation: 'AWS WAF inspects incoming HTTP/HTTPS requests on CloudFront, ALB, or API Gateway and blocks attacks like SQL injection, XSS, and malicious bots.',
  },

  // 10. Real-world AWS Scenarios
  {
    category: 'Real-world AWS Scenarios',
    difficulty: 'intermediate',
    mission_title: 'The Treasure Core Blueprint',
    clue_text: 'Clue #10: Combine serverless APIs, edge caching, and managed storage for resilient student event apps.',
    question_text: 'A university club is hosting a 500-student live quiz event expecting sudden traffic spikes at 10:00 AM. Which architecture best scales automatically with minimal server maintenance?',
    option_a: 'A single t2.micro EC2 instance running both the frontend and database on local disk',
    option_b: 'Static frontend on S3 + CloudFront, stateless API on API Gateway + AWS Lambda (or auto-scaled containers), and managed database with automated backups',
    option_c: 'Storing all quiz answers in an unencrypted public S3 bucket read directly by client browsers',
    option_d: 'Manually SSHing into servers during the exam to install Nginx workers one by one',
    correct_option: 'B',
    explanation: 'Serving static assets via S3 + CloudFront offloads frontend spikes, while serverless/auto-scaled APIs and a managed database ensure elasticity, security, and zero single-point-of-failure bottlenecks.',
  },
  {
    category: 'Real-world AWS Scenarios',
    difficulty: 'intermediate',
    mission_title: 'Incident Containment Protocol',
    clue_text: 'Clue #10B: Fast containment preserves forensic evidence while stopping leaked credentials.',
    question_text: 'You discover an AWS IAM access key was accidentally pushed to a public GitHub repository. What should you do FIRST?',
    option_a: 'Delete the GitHub commit history only and keep using the same key',
    option_b: 'Immediately deactivate/revoke the exposed access key in IAM, rotate credentials, and inspect AWS CloudTrail logs for unauthorized activity',
    option_c: 'Rename the IAM user while keeping the same active access key ID',
    option_d: 'Wait 30 days to see if the AWS monthly bill increases',
    correct_option: 'B',
    explanation: 'Automated bots scan public repositories within seconds. You must immediately revoke/deactivate the exposed key, rotate credentials, and audit CloudTrail for any unauthorized calls.',
  },
];

/**
 * Seed the primary administrator on an empty database, or safely synchronize the primary
 * administrator account with explicitly configured environment variables without creating
 * duplicates, modifying participant records, or logging passwords/hashes.
 */
export async function syncConfiguredAdministrator(
  db,
  { adminSeed = config.adminSeed, forceSync = false, log = console.log } = {}
) {
  const now = Date.now();
  const targetUsername = cleanEnvValue(adminSeed?.username).toLowerCase() || 'cloudadmin';
  const targetEmail = cleanEnvValue(adminSeed?.email).toLowerCase() || 'admin@awsclub.edu';
  const targetFullName = cleanEnvValue(adminSeed?.fullName) || 'AWS Club Lead Admin';
  const targetPassword = cleanEnvValue(adminSeed?.password) || DEFAULT_ADMIN_PASSWORD;

  const hasExplicitUsername = Boolean(
    adminSeed?.hasExplicitUsername ?? targetUsername !== 'cloudadmin'
  );
  const hasExplicitEmail = Boolean(
    adminSeed?.hasExplicitEmail ?? targetEmail !== 'admin@awsclub.edu'
  );
  const hasExplicitFullName = Boolean(
    adminSeed?.hasExplicitFullName ?? targetFullName !== 'AWS Club Lead Admin'
  );
  const hasExplicitPassword = Boolean(
    adminSeed?.hasExplicitPassword ?? (forceSync || targetPassword !== DEFAULT_ADMIN_PASSWORD)
  );

  const admins = await db.all(
    'SELECT id, username, email, full_name, password_hash, role FROM administrators ORDER BY id ASC'
  );

  if (admins.length === 0) {
    const info = await db.run(
      `INSERT INTO administrators (username, email, full_name, password_hash, role, created_at)
       VALUES (?, ?, ?, ?, 'SUPER_ADMIN', ?)`,
      targetUsername,
      targetEmail,
      targetFullName,
      hashPassword(targetPassword),
      now
    );
    return {
      action: 'created',
      adminId: info.lastInsertRowid ?? null,
      updatedFields: ['username', 'email', 'full_name', 'password_hash'],
    };
  }

  if (!forceSync && adminSeed?.syncFromEnv === false) {
    return { action: 'skipped', reason: 'SYNC_DISABLED', updatedFields: [] };
  }

  let targetAdmin = admins.find(
    (a) =>
      String(a.username || '').trim().toLowerCase() === targetUsername ||
      String(a.email || '').trim().toLowerCase() === targetEmail
  );

  if (!targetAdmin && admins.length === 1) {
    targetAdmin = admins[0];
  } else if (!targetAdmin && admins.length > 1 && forceSync) {
    targetAdmin = admins.find((a) => a.role === 'SUPER_ADMIN') || admins[0];
  }

  if (!targetAdmin) {
    return { action: 'skipped', reason: 'NO_MATCHING_ADMIN', updatedFields: [] };
  }

  const currentUsername = String(targetAdmin.username || '').trim().toLowerCase();
  const currentEmail = String(targetAdmin.email || '').trim().toLowerCase();
  const usernameTakenByOther = admins.some(
    (a) => a.id !== targetAdmin.id && String(a.username || '').trim().toLowerCase() === targetUsername
  );
  const emailTakenByOther = admins.some(
    (a) => a.id !== targetAdmin.id && String(a.email || '').trim().toLowerCase() === targetEmail
  );

  const shouldUpdateUsername =
    !usernameTakenByOther &&
    (forceSync || hasExplicitUsername || targetAdmin.username !== currentUsername) &&
    targetAdmin.username !== targetUsername;

  const shouldUpdateEmail =
    !emailTakenByOther &&
    (forceSync || hasExplicitEmail || targetAdmin.email !== currentEmail) &&
    targetAdmin.email !== targetEmail;

  const shouldUpdateFullName =
    (forceSync || hasExplicitFullName) && targetAdmin.full_name !== targetFullName;

  const passwordMatches = verifyPassword(targetPassword, targetAdmin.password_hash);
  // Never automatically downgrade an existing admin password back to the default template password
  const allowPasswordUpdate = forceSync || (hasExplicitPassword && targetPassword !== DEFAULT_ADMIN_PASSWORD);
  const shouldUpdatePassword = allowPasswordUpdate && !passwordMatches;

  const setClauses = [];
  const params = [];
  const updatedFields = [];

  if (shouldUpdateUsername) {
    setClauses.push('username = ?');
    params.push(targetUsername);
    updatedFields.push('username');
  }
  if (shouldUpdateEmail) {
    setClauses.push('email = ?');
    params.push(targetEmail);
    updatedFields.push('email');
  }
  if (shouldUpdateFullName) {
    setClauses.push('full_name = ?');
    params.push(targetFullName);
    updatedFields.push('full_name');
  }
  if (shouldUpdatePassword) {
    setClauses.push('password_hash = ?');
    params.push(hashPassword(targetPassword));
    updatedFields.push('password');
  }

  if (setClauses.length === 0) {
    return { action: 'unchanged', adminId: targetAdmin.id, updatedFields: [] };
  }

  await withTransaction(db, async (tx) => {
    await tx.run(
      `UPDATE administrators SET ${setClauses.join(', ')} WHERE id = ?`,
      ...params,
      targetAdmin.id
    );
    if (shouldUpdatePassword) {
      await tx.run(
        `UPDATE sessions SET revoked_at = ?
         WHERE subject_type = 'ADMIN' AND subject_id = ? AND revoked_at IS NULL`,
        now,
        targetAdmin.id
      );
    }
  });

  if (typeof log === 'function') {
    log(
      `[ADMIN_SYNC] Synchronized administrator #${targetAdmin.id} (updated: ${updatedFields.join(', ')}) without modifying participant records.`
    );
  }

  return {
    action: 'updated',
    adminId: targetAdmin.id,
    updatedFields,
  };
}

export async function ensureSeeded(db) {
  const now = Date.now();

  // 1. Ensure quiz_settings row exists
  const existingSettings = await db.get('SELECT id FROM quiz_settings WHERE id = 1');
  if (!existingSettings) {
    await db.run(
      `INSERT INTO quiz_settings (
        id, event_title, registration_open, quiz_enabled, exam_status, late_entry_policy,
        max_attempts, max_exam_sessions, exam_session_number,
        quiz_start_at, quiz_end_at, max_violations,
        question_duration_seconds, allow_answer_review,
        require_email_verification, updated_at
      ) VALUES (1, 'AWS DIGITAL TREASURE HUNT', 1, 1, 'WAITING', 'ALLOW', 1, 0, 1, NULL, NULL, ?, ?, 0, 1, ?)`,
      config.defaultMaxViolations,
      config.defaultQuestionDurationSeconds,
      now
    );
  }

  // 2. Ensure and safely synchronize configured primary administrator without creating duplicates
  await syncConfiguredAdministrator(db, { adminSeed: config.adminSeed });

  // 3. Seed questions if quiz_questions is empty
  const questionCount = (await db.get('SELECT COUNT(*) AS cnt FROM quiz_questions')).cnt;
  if (questionCount === 0) {
    for (const q of DEFAULT_QUESTIONS) {
      await db.run(
        `INSERT INTO quiz_questions (
          category, difficulty, mission_title, clue_text,
          question_text, option_a, option_b, option_c, option_d,
          correct_option, explanation, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        q.category,
        q.difficulty,
        q.mission_title,
        q.clue_text,
        q.question_text,
        q.option_a,
        q.option_b,
        q.option_c,
        q.option_d,
        q.correct_option,
        q.explanation,
        now,
        now
      );
    }
  }
}

// Allow running directly via `npm run seed`
const isDirectRun = process.argv[1] && process.argv[1].endsWith('seed.js');
if (isDirectRun) {
  const db = createDatabase();
  await db.ensureInitialized();
  await ensureSeeded(db);
  const qCount = (await db.get('SELECT COUNT(*) AS cnt FROM quiz_questions')).cnt;
  const aCount = (await db.get('SELECT COUNT(*) AS cnt FROM administrators')).cnt;
  console.log(`Seed complete (${db.dialect}): ${qCount} questions, ${aCount} administrator(s), settings initialized.`);
  await db.close();
}
